// Live mode on a Mac: the ears, eyes and hands. What to do is decided by live_mac.py (its child process) and the assistant's
// server; this app hears (LiveVad's rules), reads the window in front as text, presses, and draws the words on the screen.
// It is kept small on purpose: macOS ties its three permissions to this very build, and everything that changes often is in
// live_mac.py. One JSON object per line goes each way.
import AVFoundation
import AppKit
import ApplicationServices
import Carbon.HIToolbox
import CoreAudio
import ScreenCaptureKit

// MARK: - Talking to live_mac.py

struct Setup: Decodable { let python: String; let script: String; let home: String; let port: Int }

func say(_ message: [String: Any]) { Brain.shared.send(message) }

final class Brain {
  static let shared = Brain()
  private var process: Process?
  private var input: FileHandle?
  private let queue = DispatchQueue(label: "brain")
  private var rest = Data()
  var onMessage: ([String: Any]) -> Void = { _ in }
  var onGone: () -> Void = {}

  func start() throws {
    guard let at = Bundle.main.url(forResource: "setup", withExtension: "json") else { throw NSError(domain: "live", code: 1) }
    let setup = try JSONDecoder().decode(Setup.self, from: Data(contentsOf: at))
    let p = Process(), to = Pipe(), from = Pipe()
    p.executableURL = URL(fileURLWithPath: setup.python)
    p.arguments = ["-u", setup.script]
    var env = ProcessInfo.processInfo.environment
    env["PA_HOME"] = setup.home
    env["LIVE_MAC_PORT"] = String(setup.port)
    env["PATH"] = NSHomeDirectory() + "/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"
    p.environment = env
    p.standardInput = to
    p.standardOutput = from
    let log = URL(fileURLWithPath: setup.home + "/voice-inbox/live-mode/mac.log")
    if !FileManager.default.fileExists(atPath: log.path) { FileManager.default.createFile(atPath: log.path, contents: nil, attributes: [.posixPermissions: 0o600]) }
    if let out = try? FileHandle(forWritingTo: log) { out.seekToEndOfFile(); p.standardError = out }
    from.fileHandleForReading.readabilityHandler = { [weak self] handle in
      let data = handle.availableData
      if data.isEmpty { handle.readabilityHandler = nil; return }
      self?.queue.async { self?.take(data) }
    }
    p.terminationHandler = { [weak self] ended in
      DispatchQueue.main.async { if self?.process === ended { self?.process = nil; self?.input = nil; self?.onGone() } }
    }
    signal(SIGPIPE, SIG_IGN)
    try p.run()
    process = p
    input = to.fileHandleForWriting
  }

  private func take(_ data: Data) {
    rest.append(data)
    while let end = rest.firstIndex(of: 10) {
      let line = rest.subdata(in: rest.startIndex..<end)
      rest.removeSubrange(rest.startIndex...end)
      if let message = (try? JSONSerialization.jsonObject(with: line)) as? [String: Any] { onMessage(message) }
    }
  }

  func send(_ message: [String: Any]) {
    queue.async {
      guard let input = self.input, var line = try? JSONSerialization.data(withJSONObject: message) else { return }
      line.append(10)
      try? input.write(contentsOf: line)
    }
  }

  func stop() {
    let old = process
    process = nil
    send(["ev": "stop"])
    queue.async { try? self.input?.close(); self.input = nil }
    DispatchQueue.global().asyncAfter(deadline: .now() + 2) { if old?.isRunning == true { old?.terminate() } }
  }
}

// MARK: - Hearing

/// LiveVad.java, the same numbers: it cuts sound into things said, at a pause of 0.8 s.
struct Vad {
  static let frame = 320, before = 15, pause = 40, least = 10, most = 15 * 50, window = 6, starts = 4
  private(set) var room = 80.0
  private(set) var spoken = 0.0
  private var early: [[Int16]] = [], recent = [Bool](repeating: false, count: Vad.window), at = 0
  private var piece: [[Int16]]?
  private var loud = 0, quiet = 0, loudness = 0.0, low = Double.infinity, lowOver = 0
  private var x1 = 0.0, x2 = 0.0, y1 = 0.0, y2 = 0.0
  private let cut: [Double]
  var speaking: Bool { piece != nil }

  init() {
    let w = 2 * Double.pi * 300 / 16_000, c = cos(w), alpha = sin(w) / (2 * 0.5.squareRoot()), a0 = 1 + alpha
    cut = [(1 + c) / 2 / a0, -(1 + c) / a0, (1 + c) / 2 / a0, -2 * c / a0, (1 - alpha) / a0]
  }

  private mutating func level(_ frame: [Int16]) -> Double {
    var sum = 0.0
    for s in frame {
      let x = Double(s), y = cut[0] * x + cut[1] * x1 + cut[2] * x2 - cut[3] * y1 - cut[4] * y2
      x2 = x1; x1 = x; y2 = y1; y1 = y
      sum += y * y
    }
    return (sum / Double(max(1, frame.count))).squareRoot()
  }

  mutating func feed(_ frame: [Int16]) -> [Int16]? {
    let level = level(frame), over = level > max(220, room * 3)
    if piece == nil {
      early.append(frame)
      if early.count > Vad.before { early.removeFirst() }
      recent[at] = over
      at = (at + 1) % Vad.window
      if !over { room += (level - room) * 0.05 }
      let hits = recent.filter { $0 }.count
      if hits < Vad.starts { return nil }
      piece = early
      loud = hits; loudness = level * Double(hits); quiet = 0
      return nil
    }
    piece!.append(frame)
    if over { loud += 1; loudness += level; quiet = 0 } else { quiet += 1 }
    low = min(low, level)
    lowOver += 1
    if lowOver == 50 { room += (low - room) * 0.1; low = .infinity; lowOver = 0 }
    if quiet < Vad.pause && piece!.count < Vad.most { return nil }
    let ended = piece!, speech = loud >= Vad.least
    spoken = loudness / Double(max(1, loud))
    reset()
    return speech ? ended.flatMap { $0 } : nil
  }

  mutating func reset() {
    piece = nil; loud = 0; quiet = 0; low = .infinity; lowOver = 0; early = []
    recent = [Bool](repeating: false, count: Vad.window)
  }

  static func wav(_ sound: [Int16]) -> Data {
    var out = Data()
    func put<T: FixedWidthInteger>(_ v: T) { withUnsafeBytes(of: v.littleEndian) { out.append(contentsOf: $0) } }
    let bytes = UInt32(sound.count * 2)
    out.append("RIFF".data(using: .ascii)!); put(36 + bytes); out.append("WAVEfmt ".data(using: .ascii)!)
    put(UInt32(16)); put(UInt16(1)); put(UInt16(1)); put(UInt32(16_000)); put(UInt32(32_000)); put(UInt16(2)); put(UInt16(16))
    out.append("data".data(using: .ascii)!); put(bytes)
    sound.withUnsafeBytes { out.append(contentsOf: $0) } // Macs are little-endian
    return out
  }
}

/// Which other apps play sound or use the microphone, from macOS itself; no permission is needed.
enum Sound {
  private static func value<T>(_ id: AudioObjectID, _ what: AudioObjectPropertySelector, _ first: T) -> T? {
    var address = AudioObjectPropertyAddress(mSelector: what, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
    var size = UInt32(MemoryLayout<T>.size), out = first
    return withUnsafeMutablePointer(to: &out) { AudioObjectGetPropertyData(id, &address, 0, nil, &size, $0) } == noErr ? out : nil
  }

  private static func apps(_ running: AudioObjectPropertySelector) -> [String] {
    var address = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyProcessObjectList, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
    var size: UInt32 = 0
    let system = AudioObjectID(kAudioObjectSystemObject)
    guard AudioObjectGetPropertyDataSize(system, &address, 0, nil, &size) == noErr, size > 0 else { return [] }
    var ids = [AudioObjectID](repeating: 0, count: Int(size) / MemoryLayout<AudioObjectID>.size)
    guard AudioObjectGetPropertyData(system, &address, 0, nil, &size, &ids) == noErr else { return [] }
    return ids.compactMap { id in
      guard value(id, running, UInt32(0)) == 1, let pid = value(id, kAudioProcessPropertyPID, pid_t(0)), pid != getpid() else { return nil }
      guard let name = value(id, kAudioProcessPropertyBundleID, "" as CFString) as String?, !name.isEmpty else { return nil }
      return name
    }
  }

  static func playing() -> Bool { apps(kAudioProcessPropertyIsRunningOutput).contains { !$0.hasPrefix("com.apple.audio") && !$0.hasPrefix("com.apple.CoreSpeech") } }
  /// A call, a dictation or a recorder: that speech is for it.
  /// macOS's own helpers do not count (screen recording holds the microphone for hours, 23 Dec 2026), its calls and recorders do.
  static func recording() -> Bool {
    apps(kAudioProcessPropertyIsRunningInput).contains { !$0.hasPrefix("com.apple.") || ["com.apple.FaceTime", "com.apple.VoiceMemos", "com.apple.QuickTimePlayerX", "com.apple.avconferenced"].contains($0) }
  }
}

final class Ears {
  private var engine = AVAudioEngine()
  private var vad = Vad()
  private var pending: [Int16] = []
  private let queue = DispatchQueue(label: "ears")
  private var deaf = Date.distantPast
  private var media = false, frames = 0, peak: Int16 = 0, on = false
  private(set) var cancelsEcho = false
  var observer: NSObjectProtocol?

  func start() throws {
    let input = engine.inputNode
    // The Mac's own sound is taken out, as the phone's call microphone does; other apps are turned down as little as possible.
    do {
      try input.setVoiceProcessingEnabled(true)
      input.voiceProcessingOtherAudioDuckingConfiguration = .init(enableAdvancedDucking: true, duckingLevel: .min)
      cancelsEcho = true
    } catch { cancelsEcho = false }
    let from = input.outputFormat(forBus: 0)
    guard from.sampleRate > 0, from.channelCount > 0,
          let one = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: from.sampleRate, channels: 1, interleaved: false),
          let to = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16_000, channels: 1, interleaved: true),
          let converter = AVAudioConverter(from: one, to: to) else { throw NSError(domain: "live", code: 2) }
    input.installTap(onBus: 0, bufferSize: 1024, format: from) { [weak self] buffer, _ in
      // With voice processing on, some Macs give many channels; the first one is the voice.
      guard let self, let source = buffer.floatChannelData, let mono = AVAudioPCMBuffer(pcmFormat: one, frameCapacity: buffer.frameLength) else { return }
      mono.frameLength = buffer.frameLength
      memcpy(mono.floatChannelData![0], source[0], Int(buffer.frameLength) * MemoryLayout<Float>.size)
      guard let out = AVAudioPCMBuffer(pcmFormat: to, frameCapacity: AVAudioFrameCount(Double(buffer.frameLength) * 16_000 / from.sampleRate) + 32) else { return }
      var given = false
      converter.convert(to: out, error: nil) { _, status in
        status.pointee = given ? .noDataNow : .haveData
        given = true
        return mono
      }
      let sound = Array(UnsafeBufferPointer(start: out.int16ChannelData![0], count: Int(out.frameLength)))
      self.queue.async { self.take(sound) }
    }
    engine.prepare()
    try engine.start()
    on = true
    // Headphones plugged in or out: the engine stops by itself and has to be set up anew.
    observer = NotificationCenter.default.addObserver(forName: .AVAudioEngineConfigurationChange, object: engine, queue: .main) { [weak self] _ in
      guard let self, self.on else { return }
      self.stop()
      DispatchQueue.main.asyncAfter(deadline: .now() + 0.4) {
        self.engine = AVAudioEngine()
        do { try self.start() } catch { say(["ev": "mic_lost"]) }
      }
    }
  }

  func stop() {
    on = false
    if let observer { NotificationCenter.default.removeObserver(observer) }
    observer = nil
    engine.inputNode.removeTap(onBus: 0)
    engine.stop()
    queue.sync {
      // All zeros here means macOS gave no sound, which looks like a quiet room otherwise.
      say(["ev": "heard", "seconds": frames / 50, "peak": Int(peak), "room": Int(vad.room)])
      vad = Vad(); pending = []; frames = 0; peak = 0
    }
  }

  /// Its own beep starts nothing.
  func lookAway() { queue.async { self.deaf = Date().addingTimeInterval(0.4) } }

  private func take(_ sound: [Int16]) {
    pending += sound
    while pending.count >= Vad.frame {
      let frame = Array(pending.prefix(Vad.frame))
      pending.removeFirst(Vad.frame)
      frames += 1
      peak = max(peak, frame.map { $0 == .min ? .max : abs($0) }.max() ?? 0)
      if !vad.speaking && Date() < deaf { continue }
      let was = vad.speaking, piece = vad.feed(frame)
      if !was && vad.speaking {
        media = Sound.playing()
        say(["ev": "hearing", "on": true])
      } else if was && !vad.speaking {
        if let piece, !Sound.recording() {
          say(["ev": "speech", "wav": Vad.wav(piece).base64EncodedString(), "media": media,
               "mic": "mac echo=" + (cancelsEcho ? "1" : "0") + " level=" + String(Int(vad.spoken)) + " room=" + String(Int(vad.room))])
        }
        say(["ev": "hearing", "on": false])
      }
    }
  }
}

// MARK: - Seeing

struct Trouble: Error { let why: String; init(_ why: String) { self.why = why } }

enum Eyes {
  static let names = [kAXRoleAttribute, kAXSubroleAttribute, kAXTitleAttribute, kAXDescriptionAttribute, kAXValueAttribute, kAXPositionAttribute,
                      kAXSizeAttribute, kAXChildrenAttribute, kAXEnabledAttribute, kAXFocusedAttribute, kAXSelectedAttribute, "AXPlaceholderValue", kAXHelpAttribute] as [String]
  static let mostNodes = 4_000
  private static var woken = Set<pid_t>()
  /// The top left of the display that is looked at: places go out and come back counted from it.
  static var origin = CGPoint.zero
  static var extent = CGSize(width: 1440, height: 900)

  static func get(_ el: AXUIElement, _ name: String) -> CFTypeRef? {
    var out: CFTypeRef?
    return AXUIElementCopyAttributeValue(el, name as CFString, &out) == .success ? out : nil
  }

  static func front() throws -> (NSRunningApplication, AXUIElement) {
    guard AXIsProcessTrusted() else { throw Trouble("Live Mode may not see the screen yet: switch it on under Accessibility in System Settings") }
    // Opened by its icon, Live Mode itself is in front, though it has no window: the app with the menu bar is meant.
    guard let app = DispatchQueue.main.sync(execute: { () -> NSRunningApplication? in
      let front = NSWorkspace.shared.frontmostApplication
      return front?.processIdentifier == getpid() ? NSWorkspace.shared.menuBarOwningApplication : front
    }) else { throw Trouble("no app is in front") }
    let el = AXUIElementCreateApplication(app.processIdentifier)
    AXUIElementSetMessagingTimeout(el, 1.0)
    if woken.insert(app.processIdentifier).inserted {
      // Browsers and apps built like them show their pages to helper apps only when asked.
      let asked = AXUIElementSetAttributeValue(el, "AXManualAccessibility" as CFString, kCFBooleanTrue)
      if asked != .success, ["com.google.Chrome", "com.microsoft.edgemac", "com.brave.Browser", "ai.perplexity.comet", "company.thebrowser.Browser", "com.openai.atlas"].contains(app.bundleIdentifier ?? "") {
        AXUIElementSetAttributeValue(el, "AXEnhancedUserInterface" as CFString, kCFBooleanTrue)
      }
      Thread.sleep(forTimeInterval: 0.6)
    }
    return (app, el)
  }

  /// Locked, or macOS answers helper apps as if it were, which can go on after a remote session: nothing can be read or pressed.
  static func locked() -> Bool {
    if (CGSessionCopyCurrentDictionary() as? [String: Any])?["CGSSessionScreenIsLocked"] as? Bool == true { return true }
    let finder = NSRunningApplication.runningApplications(withBundleIdentifier: "com.apple.finder").first
    guard let finder else { return false }
    let el = AXUIElementCreateApplication(finder.processIdentifier)
    AXUIElementSetMessagingTimeout(el, 1.0)
    return (get(el, kAXChildrenAttribute) as? [AXUIElement] ?? []).contains { CFEqual($0, el) }
  }

  static func rest() {
    for pid in woken { AXUIElementSetAttributeValue(AXUIElementCreateApplication(pid), "AXEnhancedUserInterface" as CFString, kCFBooleanFalse) }
    woken = []
  }

  static func window(_ app: AXUIElement) -> AXUIElement? {
    // On a locked Mac each app gives itself for its windows: only a window counts.
    func real(_ el: AXUIElement) -> Bool { [kAXWindowRole, kAXSheetRole, kAXDrawerRole].contains(get(el, kAXRoleAttribute) as? String ?? "") }
    for name in [kAXFocusedWindowAttribute, kAXMainWindowAttribute] { if let w = get(app, name), real(w as! AXUIElement) { return (w as! AXUIElement) } }
    let all = (get(app, kAXWindowsAttribute) as? [AXUIElement] ?? []) + (get(app, kAXChildrenAttribute) as? [AXUIElement] ?? [])
    return all.first(where: real)
  }

  static func rect(_ position: Any?, _ size: Any?) -> CGRect? {
    var p = CGPoint.zero, s = CGSize.zero
    guard let position, let size, CFGetTypeID(position as CFTypeRef) == AXValueGetTypeID(), CFGetTypeID(size as CFTypeRef) == AXValueGetTypeID(),
          AXValueGetValue(position as! AXValue, .cgPoint, &p), AXValueGetValue(size as! AXValue, .cgSize, &s) else { return nil }
    return CGRect(origin: p, size: s)
  }

  static func escaped(_ text: String, most: Int = 300) -> String {
    var out = ""
    for u in text.prefix(most).unicodeScalars {
      switch u {
      case "&": out += "&amp;"
      case "<": out += "&lt;"
      case ">": out += "&gt;"
      case "\"": out += "&quot;"
      default: out += u.value < 32 || u.value == 0xFFFE || u.value == 0xFFFF ? " " : String(u)
      }
    }
    return out
  }

  /// The window in front, then the menu bar, in the shape Android's own screen text has: phone_steps.read_screen reads both.
  static func look() throws -> [String: Any] {
    let (app, el) = try front()
    let window = window(el)
    var frame = CGRect.zero
    if let window { frame = rect(get(window, kAXPositionAttribute), get(window, kAXSizeAttribute)) ?? .zero }
    var ids = [CGDirectDisplayID](repeating: 0, count: 4), n: UInt32 = 0
    CGGetDisplaysWithRect(frame.isEmpty ? CGDisplayBounds(CGMainDisplayID()) : frame, 4, &ids, &n)
    let display = ids.prefix(Int(n)).max { CGDisplayBounds($0).intersection(frame).width * CGDisplayBounds($0).intersection(frame).height
      < CGDisplayBounds($1).intersection(frame).width * CGDisplayBounds($1).intersection(frame).height } ?? CGMainDisplayID()
    let bounds = CGDisplayBounds(display)
    origin = bounds.origin
    extent = bounds.size
    let package = app.bundleIdentifier ?? "unknown"
    var xml = "<hierarchy>", left = mostNodes, password = false, page = ""
    let until = Date().addingTimeInterval(3)

    func text(_ v: Any?) -> String { (v as? String) ?? (v as? NSNumber)?.stringValue ?? "" }

    // Each part once: on a locked Mac an app is its own child, without end (24 Dec 2026).
    struct Part: Hashable {
      let el: AXUIElement
      static func == (a: Part, b: Part) -> Bool { CFEqual(a.el, b.el) }
      func hash(into h: inout Hasher) { h.combine(CFHash(el)) }
    }
    var met = Set<Part>()

    func walk(_ el: AXUIElement, _ clip: CGRect, _ depth: Int, _ web: Bool) {
      if left <= 0 || depth > 60 || Date() > until || !met.insert(Part(el: el)).inserted { return }
      left -= 1
      var raw: CFArray?
      guard AXUIElementCopyMultipleAttributeValues(el, names as CFArray, [], &raw) == .success, let got = raw as? [Any], got.count == names.count else { return }
      let role = text(got[0]), sub = text(got[1])
      let box = rect(got[5], got[6]) ?? .zero
      let seen = box.intersection(clip)
      let menu = role == kAXMenuRole || role == kAXMenuItemRole // an open menu reaches outside its window
      if !menu, box.width > 0, box.height > 0, seen.isNull || seen.width < 1 || seen.height < 1 { return }
      if menu, box.width < 1 || box.height < 1 { return }
      // Chrome squeezes what is scrolled out of sight into a line at the edge: it is not on the screen, though parts of it may be.
      if web, !menu, seen.width <= 1 || seen.height <= 1 {
        for child in got[7] as? [AXUIElement] ?? [] { walk(child, clip, depth + 1, web) }
        return
      }
      let shown = menu ? box : seen
      let title = text(got[2]), described = text(got[3]), value = got[4], hint = text(got[11])
      let secure = sub == kAXSecureTextFieldSubrole
      if secure { password = true }
      var kind = "ViewGroup", clicks = false, checks = false, on = false, edits = false, words = title, about = described
      switch role {
      case kAXButtonRole, kAXMenuButtonRole, kAXMenuItemRole, kAXMenuBarItemRole, kAXDisclosureTriangleRole, "AXTab", "AXDockItem": kind = role == kAXMenuItemRole ? "MenuItem" : "Button"; clicks = true
        if sub == "AXToggle" || sub == "AXSwitch" { kind = "Switch"; checks = true; on = (value as? NSNumber)?.intValue == 1 }
      case kAXPopUpButtonRole: kind = "Spinner"; clicks = true; if words.isEmpty { words = text(value) } else { about = text(value) }
      case kAXCheckBoxRole: kind = sub == "AXSwitch" || sub == "AXToggle" ? "Switch" : "CheckBox"; clicks = true; checks = true; on = (value as? NSNumber)?.intValue == 1
      case kAXRadioButtonRole: kind = "RadioButton"; clicks = true; checks = sub != "AXTabButton"; on = (value as? NSNumber)?.intValue == 1
      case "AXLink": kind = "Link"; clicks = true
      case kAXTextFieldRole, kAXTextAreaRole, kAXComboBoxRole:
        var can: DarwinBoolean = false
        AXUIElementIsAttributeSettable(el, kAXValueAttribute as CFString, &can)
        edits = can.boolValue || secure || web
        kind = edits ? "EditText" : "TextView"
        words = secure ? "" : text(value)
        if about.isEmpty { about = title }
      case kAXStaticTextRole, "AXHeading": kind = "TextView"; words = text(value).isEmpty ? title : text(value)
      case kAXImageRole: kind = "ImageView"
      case kAXSliderRole: kind = "SeekBar"; clicks = true; words = title.isEmpty ? described : title; about = text(value)
      case kAXRowRole, "AXCell": kind = "Row"; clicks = role == kAXRowRole
      case "AXWebArea": if page.isEmpty { page = (get(el, "AXURL") as? URL)?.absoluteString ?? "" }; words = ""; about = ""
      case kAXWindowRole, kAXSheetRole, kAXDrawerRole: kind = "ViewGroup"
      default:
        // A thing on a web page that was made pressable without being a button.
        if web, role == kAXGroupRole, !(title + described).isEmpty {
          var actions: CFArray?
          if AXUIElementCopyActionNames(el, &actions) == .success, (actions as? [String])?.contains(kAXPressAction) == true { clicks = true }
        }
      }
      if words.isEmpty && about.isEmpty && clicks { about = text(got[12]) }
      let enabled = (got[8] as? NSNumber)?.boolValue ?? true, focused = (got[9] as? NSNumber)?.boolValue ?? false
      let selected = (got[10] as? NSNumber)?.boolValue ?? false
      func flag(_ name: String, _ v: Bool) -> String { v ? " \(name)=\"true\"" : "" }
      let place = shown.isNull ? CGRect.zero : shown.offsetBy(dx: -origin.x, dy: -origin.y)
      xml += "<node class=\"\(kind)\" package=\"\(escaped(package))\" text=\"\(escaped(words.count <= 2000 ? words : edits ? String(words.prefix(1000)) + " … " + String(words.suffix(997)) : kind == "TextView" && !clicks ? String(words.prefix(1999)) + "…" : words, most: edits || kind == "TextView" && !clicks ? 2000 : 300))\" content-desc=\"\(escaped(about))\" hint=\"\(escaped(hint))\""
        + " bounds=\"[\(Int(place.minX)),\(Int(place.minY))][\(Int(place.maxX)),\(Int(place.maxY))]\" enabled=\"\(enabled)\""
        + flag("clickable", clicks) + flag("checkable", checks) + flag("checked", on) + flag("editable", edits) + flag("password", secure)
        + flag("focused", focused && (edits || clicks)) + flag("selected", selected) + ">"
      // The text inside a button, a link or a box is its name, which is there already.
      let whole = !edits && !(clicks && !(words + about).isEmpty && role != kAXRowRole && role != kAXMenuItemRole && role != kAXMenuBarItemRole && role != kAXPopUpButtonRole)
      if whole, let children = got[7] as? [AXUIElement] {
        let inside = ["AXScrollArea", "AXWebArea", "AXWindow", "AXSheet"].contains(role) && !shown.isNull && !shown.isEmpty ? shown : clip
        for child in children { walk(child, inside, depth + 1, web || role == "AXWebArea") }
      }
      xml += "</node>"
    }

    if let window { walk(window, frame.isEmpty ? bounds : frame.intersection(bounds), 0, false) }
    let title = window.flatMap { get($0, kAXTitleAttribute) as? String } ?? ""
    // The menu bar takes little and is often the shortest way.
    if let bar = get(el, kAXMenuBarAttribute), !password {
      left = max(left, 400)
      xml += "<node class=\"Menus\" package=\"\(escaped(package))\" text=\"Menu bar\" bounds=\"[0,0][\(Int(extent.width)),24]\">"
      for item in (get(bar as! AXUIElement, kAXChildrenAttribute) as? [AXUIElement] ?? []).dropFirst().prefix(14) { walk(item, bounds, 1, false) }
      xml += "</node>"
    }
    xml += "</hierarchy>"
    return ["xml": xml, "bundle": package, "app": app.localizedName ?? package, "title": title, "page": page, "password": password,
            "width": Int(extent.width), "height": Int(extent.height), "nodes": mostNodes - left]
  }

  static func picture(longest: Int, png: Bool) throws -> [String: Any] {
    guard CGPreflightScreenCaptureAccess() else { throw Trouble("no permission for pictures of the screen") }
    let done = DispatchSemaphore(value: 0)
    var image: CGImage?
    let at = origin
    Task {
      defer { done.signal() }
      guard let content = try? await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true) else { return }
      guard let display = content.displays.first(where: { $0.frame.origin == at }) ?? content.displays.first else { return }
      let own = content.applications.filter { $0.processID == getpid() }
      let how = SCStreamConfiguration(), scale = min(1, Double(longest) / Double(max(display.width, display.height)))
      how.width = Int(Double(display.width) * scale)
      how.height = Int(Double(display.height) * scale)
      how.showsCursor = false
      image = try? await SCScreenshotManager.captureImage(contentFilter: SCContentFilter(display: display, excludingApplications: own, exceptingWindows: []), configuration: how)
    }
    guard done.wait(timeout: .now() + 5) == .success, let image,
          let data = NSBitmapImageRep(cgImage: image).representation(using: png ? .png : .jpeg, properties: png ? [:] : [.compressionFactor: 0.6]) else { throw Trouble("no picture could be taken") }
    return ["data": data.base64EncodedString(), "width": image.width, "height": image.height]
  }
}

// MARK: - Pressing

enum Hands {
  static let source = CGEventSource(stateID: .combinedSessionState)

  static func mouse(_ type: CGEventType, _ at: CGPoint, _ button: CGMouseButton = .left, clicks: Int64 = 1) {
    let event = CGEvent(mouseEventSource: source, mouseType: type, mouseCursorPosition: at, mouseButton: button)
    event?.setIntegerValueField(.mouseEventClickState, value: clicks)
    event?.post(tap: .cghidEventTap)
  }

  static func pause(_ ms: Int) { Thread.sleep(forTimeInterval: Double(ms) / 1000) }

  /// The place on all displays, only while the app that was looked at is what lies there.
  static func spot(_ x: Double, _ y: Double) throws -> CGPoint {
    let at = CGPoint(x: x + Eyes.origin.x, y: y + Eyes.origin.y)
    let (app, _) = try Eyes.front()
    var hit: AXUIElement?, pid: pid_t = 0
    if AXUIElementCopyElementAtPosition(AXUIElementCreateSystemWide(), Float(at.x), Float(at.y), &hit) == .success, let hit, AXUIElementGetPid(hit, &pid) == .success,
       pid != app.processIdentifier, pid != getpid(), NSRunningApplication(processIdentifier: pid)?.activationPolicy == .regular {
      throw Trouble("another window covers it")
    }
    return at
  }

  /// The pointer goes back to where the person left it.
  static func back(_ was: CGPoint?) { pause(60); if let was { CGWarpMouseCursorPosition(was); CGAssociateMouseAndMouseCursorPosition(1) } }
  static var pointer: CGPoint? { CGEvent(source: nil)?.location }

  static func click(_ x: Double, _ y: Double, right: Bool = false, times: Int = 1) throws {
    let at = try spot(x, y), was = pointer
    mouse(.mouseMoved, at)
    pause(40)
    for i in 1...max(1, times) {
      mouse(right ? .rightMouseDown : .leftMouseDown, at, right ? .right : .left, clicks: Int64(i))
      pause(40)
      mouse(right ? .rightMouseUp : .leftMouseUp, at, right ? .right : .left, clicks: Int64(i))
    }
    back(was)
  }

  static func drag(_ x1: Double, _ y1: Double, _ x2: Double, _ y2: Double) throws {
    let from = try spot(x1, y1), to = CGPoint(x: x2 + Eyes.origin.x, y: y2 + Eyes.origin.y), was = pointer
    mouse(.mouseMoved, from); pause(40)
    mouse(.leftMouseDown, from); pause(150)
    for i in 1...30 {
      mouse(.leftMouseDragged, CGPoint(x: from.x + (to.x - from.x) * Double(i) / 30, y: from.y + (to.y - from.y) * Double(i) / 30))
      pause(15)
    }
    pause(150)
    mouse(.leftMouseUp, to)
    back(was)
  }

  static func scroll(_ x: Double, _ y: Double, _ dy: Int, _ dx: Int) throws {
    let at = try spot(x, y), was = pointer
    mouse(.mouseMoved, at); pause(40)
    for _ in 0..<8 {
      CGEvent(scrollWheelEvent2Source: source, units: .pixel, wheelCount: 2, wheel1: Int32(dy / 8), wheel2: Int32(dx / 8), wheel3: 0)?.post(tap: .cghidEventTap)
      pause(15)
    }
    back(was)
  }

  static let keys: [String: Int] = [
    "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9, "b": 11, "q": 12, "w": 13, "e": 14, "r": 15, "y": 16, "t": 17,
    "1": 18, "2": 19, "3": 20, "4": 21, "6": 22, "5": 23, "=": 24, "9": 25, "7": 26, "-": 27, "8": 28, "0": 29, "]": 30, "o": 31, "u": 32, "[": 33, "i": 34, "p": 35,
    "l": 37, "j": 38, "'": 39, "k": 40, ";": 41, ",": 43, "/": 44, "n": 45, "m": 46, ".": 47, "enter": 36, "return": 36, "tab": 48, "space": 49, "delete": 51, "escape": 53,
    "left": 123, "right": 124, "down": 125, "up": 126, "home": 115, "end": 119, "pageup": 116, "pagedown": 121, "f5": 96, "f11": 103,
  ]

  static func press(_ combo: String) throws {
    var flags = CGEventFlags(), code: Int?
    for part in combo.lowercased().split(separator: "+").map(String.init) {
      switch part {
      case "cmd", "command": flags.insert(.maskCommand)
      case "ctrl", "control": flags.insert(.maskControl)
      case "alt", "option": flags.insert(.maskAlternate)
      case "shift": flags.insert(.maskShift)
      default: code = keys[part]
      }
    }
    guard let code else { throw Trouble("no such key: " + combo) }
    for down in [true, false] {
      let event = CGEvent(keyboardEventSource: source, virtualKey: CGKeyCode(code), keyDown: down)
      event?.flags = flags
      event?.post(tap: .cghidEventTap)
      pause(20)
    }
  }

  /// With `bare`, for an app that takes keys without a text box, such as Calculator.
  static func type(_ text: String, replace: Bool, bare: Bool) throws {
    if IsSecureEventInputEnabled() { throw Trouble("a password box has the keyboard") }
    let (_, app) = try Eyes.front()
    if bare {
      for one in text.lowercased().map(String.init) where !one.trimmingCharacters(in: .whitespaces).isEmpty { try stroke(one); pause(60) }
      return
    }
    guard let box = Eyes.get(app, kAXFocusedUIElementAttribute) else { throw Trouble("no text box has the cursor") }
    let role = Eyes.get(box as! AXUIElement, kAXRoleAttribute) as? String ?? "", sub = Eyes.get(box as! AXUIElement, kAXSubroleAttribute) as? String ?? ""
    if sub == kAXSecureTextFieldSubrole { throw Trouble("a password box has the keyboard") }
    if role == kAXButtonRole || role == kAXWindowRole || role == "AXWebArea" { throw Trouble("no text box has the cursor") }
    try press(replace ? "cmd+a" : "cmd+down")
    pause(60)
    if text.contains("\n") || text.count > 200 {
      // In one go: typed line by line, a line break would send a message.
      let board = NSPasteboard.general, was = board.pasteboardItems?.compactMap { item -> NSPasteboardItem? in
        let copy = NSPasteboardItem()
        for kind in item.types { if let data = item.data(forType: kind) { copy.setData(data, forType: kind) } }
        return copy
      }
      board.clearContents()
      board.setString(text, forType: .string)
      try press("cmd+v")
      pause(700)
      board.clearContents()
      if let was, !was.isEmpty { board.writeObjects(was) }
      return
    }
    let units = Array(text.utf16)
    for start in stride(from: 0, to: units.count, by: 16) {
      var part = Array(units[start..<min(start + 16, units.count)])
      for down in [true, false] {
        let event = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: down)
        event?.flags = []
        event?.keyboardSetUnicodeString(stringLength: part.count, unicodeString: &part)
        event?.post(tap: .cghidEventTap)
      }
      pause(12)
    }
  }

  private static func stroke(_ one: String) throws {
    let shifted = ["+": "=", "*": "8", "%": "5", "(": "9", ")": "0", "^": "6"][one]
    try press(shifted.map { "shift+" + $0 } ?? one)
  }

  /// The play, next and previous keys of the keyboard: they work in whatever plays.
  static func media(_ key: Int32) {
    for down in [true, false] {
      let state = down ? 0xA : 0xB
      let event = NSEvent.otherEvent(with: .systemDefined, location: .zero, modifierFlags: NSEvent.ModifierFlags(rawValue: UInt(state << 8)), timestamp: 0,
                                     windowNumber: 0, context: nil, subtype: 8, data1: Int(key) << 16 | state << 8, data2: -1)
      event?.cgEvent?.post(tap: .cghidEventTap)
    }
  }

  static func open(_ bundle: String) throws {
    guard let at = NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundle) else { throw Trouble("the app did not open") }
    try wait { done in NSWorkspace.shared.openApplication(at: at, configuration: .init()) { app, _ in done(app != nil) } }
    for _ in 0..<30 where DispatchQueue.main.sync(execute: { NSWorkspace.shared.frontmostApplication?.bundleIdentifier }) != bundle { pause(100) }
    pause(500)
  }

  static func go(_ address: String, _ bundle: String) throws {
    guard let url = URL(string: address), ["http", "https"].contains(url.scheme ?? "") else { throw Trouble("that is no web address") }
    let browser = NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundle) ?? NSWorkspace.shared.urlForApplication(toOpen: url)
    guard let browser else { throw Trouble("no browser was found") }
    try wait { done in NSWorkspace.shared.open([url], withApplicationAt: browser, configuration: .init()) { app, _ in done(app != nil) } }
    pause(1500)
  }

  private static func wait(_ start: (@escaping (Bool) -> Void) -> Void) throws {
    let done = DispatchSemaphore(value: 0)
    var fine = false
    start { fine = $0; done.signal() }
    guard done.wait(timeout: .now() + 10) == .success, fine else { throw Trouble("the app did not open") }
  }

  static func apps() -> [[String: Any]] {
    var out: [[String: Any]] = [], had = Set<String>()
    let browsers = Set(NSWorkspace.shared.urlsForApplications(toOpen: URL(string: "https://example.com")!).compactMap { Bundle(url: $0)?.bundleIdentifier })
    let standard = NSWorkspace.shared.urlForApplication(toOpen: URL(string: "https://example.com")!).flatMap { Bundle(url: $0)?.bundleIdentifier } ?? ""
    func add(_ url: URL) {
      guard let bundle = Bundle(url: url)?.bundleIdentifier, had.insert(bundle).inserted else { return }
      let label = FileManager.default.displayName(atPath: url.path).replacingOccurrences(of: ".app", with: "")
      out.append(["label": label, "package": bundle, "browser": browsers.contains(bundle), "standard": bundle == standard])
    }
    for folder in ["/Applications", "/System/Applications", "/System/Applications/Utilities", NSHomeDirectory() + "/Applications", "/System/Cryptexes/App/System/Applications"] {
      for name in (try? FileManager.default.contentsOfDirectory(atPath: folder))?.sorted() ?? [] {
        let at = URL(fileURLWithPath: folder).appendingPathComponent(name)
        if name.hasSuffix(".app") { add(at) } else if !name.hasPrefix(".") && !folder.hasPrefix("/System") {
          for inner in (try? FileManager.default.contentsOfDirectory(atPath: at.path)) ?? [] where inner.hasSuffix(".app") { add(at.appendingPathComponent(inner)) }
        }
      }
    }
    add(URL(fileURLWithPath: "/System/Library/CoreServices/Finder.app"))
    return Array(out.prefix(400))
  }
}

// MARK: - The words on the screen

final class Caption {
  private let panel = NSPanel(contentRect: .zero, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: true)
  private let label = NSTextField(wrappingLabelWithString: "")

  init() {
    panel.level = .statusBar
    panel.backgroundColor = .clear
    panel.isOpaque = false
    panel.hasShadow = false
    panel.ignoresMouseEvents = true
    panel.hidesOnDeactivate = false
    panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary]
    label.alignment = .center
    label.font = .systemFont(ofSize: 19, weight: .semibold)
    label.textColor = .white
    let shade = NSShadow()
    shade.shadowColor = NSColor.black.withAlphaComponent(0.9)
    shade.shadowBlurRadius = 5
    label.shadow = shade
    label.wantsLayer = true
    panel.contentView = NSView()
    panel.contentView?.addSubview(label)
  }

  func show(_ text: String) {
    if text.isEmpty { panel.orderOut(nil); return }
    guard let screen = NSScreen.main else { return }
    label.stringValue = text
    let width = min(820, screen.visibleFrame.width - 80)
    let height = label.sizeThatFits(NSSize(width: width - 24, height: 400)).height + 16
    panel.setFrame(NSRect(x: screen.visibleFrame.midX - width / 2, y: screen.visibleFrame.minY + 40, width: width, height: height), display: true)
    label.frame = NSRect(x: 12, y: 8, width: width - 24, height: height - 16)
    panel.orderFrontRegardless()
  }
}

// MARK: - The app

final class Delegate: NSObject, NSApplicationDelegate {
  private let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
  private let caption = Caption()
  private let ears = Ears()
  private var on = false
  private var hot: EventHotKeyRef?
  private let work = DispatchQueue(label: "hands")
  private let looks = DispatchQueue(label: "eyes")
  private var full: Bool { get { UserDefaults.standard.bool(forKey: "full") } set { UserDefaults.standard.set(newValue, forKey: "full") } }
  private var toldPictures = false

  func applicationDidFinishLaunching(_: Notification) {
    draw()
    Brain.shared.onMessage = { [weak self] message in self?.take(message) }
    Brain.shared.onGone = { [weak self] in
      guard let self, self.on else { return }
      self.off("Live mode stopped because of an error.")
    }
    var kind = EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed))
    InstallEventHandler(GetApplicationEventTarget(), { _, _, _ in
      DispatchQueue.main.async { (NSApp.delegate as? Delegate)?.toggle() }
      return noErr
    }, 1, &kind, nil, nil)
    RegisterEventHotKey(UInt32(kVK_ANSI_L), UInt32(controlKey | optionKey), EventHotKeyID(signature: 0x50414C4D, id: 1), GetApplicationEventTarget(), 0, &hot)
    for name in [NSWorkspace.screensDidSleepNotification, NSWorkspace.sessionDidResignActiveNotification] {
      NSWorkspace.shared.notificationCenter.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in self?.off("") }
    }
    DistributedNotificationCenter.default().addObserver(forName: .init("com.apple.screenIsLocked"), object: nil, queue: .main) { [weak self] _ in self?.off("") }
  }

  func applicationShouldHandleReopen(_: NSApplication, hasVisibleWindows _: Bool) -> Bool {
    if let app = NSWorkspace.shared.menuBarOwningApplication, app.processIdentifier != getpid() { app.activate() } // the keyboard stays with it
    toggle()
    return false
  }
  func applicationWillTerminate(_: Notification) { if on { off("") } }

  private func draw() {
    item.button?.image = NSImage(systemSymbolName: on ? "waveform.circle.fill" : "waveform", accessibilityDescription: on ? "Live mode is on" : "Live mode is off")
    let menu = NSMenu()
    func add(_ title: String, _ action: Selector?, _ key: String = "", state: Bool = false) {
      let one = NSMenuItem(title: title, action: action, keyEquivalent: key)
      one.target = self
      one.state = state ? .on : .off
      menu.addItem(one)
    }
    add(on ? "Switch live mode off" : "Switch live mode on", #selector(toggle), "l")
    menu.items.last?.keyEquivalentModifierMask = [.control, .option]
    menu.addItem(.separator())
    add("Full access (payments and orders, after a yes)", #selector(flipFull), state: full)
    add("Permissions…", #selector(permissions))
    menu.addItem(.separator())
    add("Quit", #selector(quit))
    item.menu = menu
  }

  @objc private func flipFull() { full.toggle(); draw(); if on { say(["ev": "full", "on": full]) } }
  @objc private func quit() { NSApp.terminate(nil) }

  @objc private func permissions() {
    AVCaptureDevice.requestAccess(for: .audio) { _ in }
    _ = AXIsProcessTrustedWithOptions([kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary)
    CGRequestScreenCaptureAccess()
  }

  /// A line without live mode: it is gone after a few seconds.
  private func tell(_ text: String) {
    caption.show(text)
    DispatchQueue.main.asyncAfter(deadline: .now() + 5) { [weak self] in if self?.on == false { self?.caption.show("") } }
  }

  @objc func toggle() {
    if on { off(""); return }
    AVCaptureDevice.requestAccess(for: .audio) { [weak self] allowed in DispatchQueue.main.async { self?.begin(allowed) } }
  }

  private func begin(_ microphone: Bool) {
    if on { return }
    guard microphone else { tell("Live mode needs the microphone: System Settings, Privacy & Security, Microphone."); return }
    guard AXIsProcessTrusted() else {
      _ = AXIsProcessTrustedWithOptions([kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary)
      tell("Live mode needs Accessibility to read and press: switch on Live Mode there, then try again.")
      return
    }
    if Eyes.locked() { tell("The Mac is locked for helper apps. Lock and unlock it once, then switch live mode on again."); return }
    if !CGPreflightScreenCaptureAccess(), !toldPictures { toldPictures = true; CGRequestScreenCaptureAccess() }
    if Sound.recording() { tell("Another app is using the microphone, such as a call. Live mode did not start."); return }
    do { try Brain.shared.start(); try ears.start() } catch {
      Brain.shared.stop()
      tell("The microphone could not be opened.")
      return
    }
    on = true
    draw()
    say(["ev": "start", "full": full])
    work.async { say(["ev": "apps", "apps": Hands.apps()]) }
  }

  private func off(_ why: String) {
    if !on { return }
    on = false
    ears.stop()
    Brain.shared.stop()
    looks.async { Eyes.rest() }
    draw()
    tell(why.isEmpty ? "Live mode is off" : why)
  }

  private func number(_ m: [String: Any], _ key: String) -> Double { (m[key] as? NSNumber)?.doubleValue ?? 0 }

  private func take(_ m: [String: Any]) {
    let op = m["op"] as? String ?? "", text = m["text"] as? String ?? ""
    switch op {
    case "words": DispatchQueue.main.async { if self.on { self.caption.show(text) } }; return
    case "beep":
      ears.lookAway()
      DispatchQueue.main.async { NSSound(named: text == "handed" ? "Glass" : "Tink")?.play() }
      return
    case "off": DispatchQueue.main.async { self.off(text) }; return
    default: break
    }
    guard let id = m["id"] as? Int else { return }
    (op == "look" || op == "picture" ? looks : work).async {
      var out: [String: Any] = ["id": id, "ok": true]
      do {
        // Nothing is pressed once live mode is off.
        guard DispatchQueue.main.sync(execute: { self.on }) else { throw Trouble("live mode is off") }
        switch op {
        case "look": out.merge(try Eyes.look()) { $1 }
        case "picture": out.merge(try Eyes.picture(longest: Int(self.number(m, "longest")), png: m["png"] as? Bool == true)) { $1 }
        case "click": try Hands.click(self.number(m, "x"), self.number(m, "y"), right: m["right"] as? Bool == true, times: max(1, Int(self.number(m, "times"))))
        case "drag": try Hands.drag(self.number(m, "x1"), self.number(m, "y1"), self.number(m, "x2"), self.number(m, "y2"))
        case "scroll": try Hands.scroll(self.number(m, "x"), self.number(m, "y"), Int(self.number(m, "dy")), Int(self.number(m, "dx")))
        case "keys": try Hands.press(text)
        case "type": try Hands.type(text, replace: m["replace"] as? Bool == true, bare: m["bare"] as? Bool == true)
        case "open": try Hands.open(text)
        case "go": try Hands.go(text, m["bundle"] as? String ?? "")
        case "media": Hands.media(Int32(self.number(m, "key")))
        case "playing": out["playing"] = Sound.playing()
        default: throw Trouble("unknown: " + op)
        }
      } catch let trouble as Trouble { out["ok"] = false; out["why"] = trouble.why } catch { out["ok"] = false; out["why"] = "it did not work" }
      say(out)
    }
  }
}

@main
struct LiveMac {
  static func main() {
    // For the checks in build.sh, without any permission: the voice cutter on a sound file, and the list of apps.
    if CommandLine.arguments.count > 2, CommandLine.arguments[1] == "--cut", let data = FileManager.default.contents(atPath: CommandLine.arguments[2]) {
      let sound = data.dropFirst(44).withUnsafeBytes { Array($0.bindMemory(to: Int16.self)) }
      var vad = Vad(), pieces: [Double] = []
      for at in stride(from: 0, to: sound.count - Vad.frame, by: Vad.frame) { if let one = vad.feed(Array(sound[at..<at + Vad.frame])) { pieces.append(Double(one.count) / 16_000) } }
      print(pieces.map { String(format: "%.1f", $0) }.joined(separator: " "))
      return
    }
    if CommandLine.arguments.contains("--apps") { print(Hands.apps().count, "apps; other sound:", Sound.playing(), "other microphone:", Sound.recording()); return }
    let app = NSApplication.shared, delegate = Delegate()
    app.delegate = delegate
    app.setActivationPolicy(.accessory)
    withExtendedLifetime(delegate) { app.run() }
  }
}
