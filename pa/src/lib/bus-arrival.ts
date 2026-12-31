/**
 * Mail between the operator's own installs, and mail to a conversation of this
 * one, is taken in when it lands. The `bus-ingest` and `bus-deliver` jobs keep
 * their schedule as the net under this.
 *
 * The receiving install watches its own spool: a peer on another computer may
 * run one forced command there (bus-receiver.sh), which only writes the file.
 */
import { existsSync, mkdirSync, watch, type FSWatcher } from 'fs';
import { join } from 'path';
import { busSpoolDir, readMachineList } from './bus-machines.js';
import { busAddressKind } from './bus-addresses.js';
import { isTurnProfile } from './bus-pairs.js';
import { BUS_CARD_READER, BUS_ID_RE, busDir, listBusMessages } from './bus-queue.js';
import { log } from './log.js';
import { addressFromQueueFilename } from './maintenance/jobs/bus-drain.js';
import { readLiveDeliveryCached } from './voice-inbox-routing-config.js';

const MODULE = 'pa/bus-arrival';

export interface BusArrivals {
  /** Watches no more; resolves when a pass that is still running has ended. */
  close: () => Promise<void>;
}

/** A change in the queue folder that is new mail for a conversation. The stamps
 *  that a pass and the readers write there are changes too. */
async function conversationMail(name: string | null): Promise<boolean> {
  const address = name === null ? null : addressFromQueueFilename(name);
  if (address === null || busAddressKind(address) !== 'conversation') return false;
  return (await listBusMessages(address)).some((e) => !e.readBy?.includes(BUS_CARD_READER));
}

/** Runs `pass` when a file lands in the spool of a personal or work peer (a
 *  family member's mail waits for the jobs), or mail in the queue of a
 *  conversation. One pass at a time, and one more when mail landed during it.
 *  The machine list is read once, here. */
export function watchBusArrivals(pass: (stopped: () => boolean) => Promise<void>): BusArrivals {
  const watchers: FSWatcher[] = [];
  let closed = false;
  let waiting = false;
  let running: Promise<void> | null = null;

  const warn = (message: string, err: unknown): void =>
    log('warn', MODULE, `bus-arrival: ${message}: ${err instanceof Error ? err.message : String(err)}`);

  const arrived = (): void => {
    waiting = true;
    running ??= (async () => {
      while (waiting && !closed) {
        waiting = false;
        await pass(() => closed).catch((err) => warn('a pass failed, the scheduled jobs have the mail', err));
      }
      running = null;
    })();
  };

  const watchMail = (dir: string, whose: string, isMail: (name: string | null) => boolean | Promise<boolean>): void => {
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const watcher = watch(dir, (_event, name) => {
        void (async () => {
          if (!closed && readLiveDeliveryCached() && await isMail(name)) arrived();
        })();
      });
      watcher.on('error', (err) => { watcher.close(); warn(`stopped watching the mail of ${whose}`, err); });
      watcher.unref(); // never what keeps the job loop alive
      watchers.push(watcher);
    } catch (err) {
      warn(`cannot watch the mail of ${whose}`, err);
    }
  };

  watchMail(busDir(), 'this install', conversationMail);
  void (async () => {
    for (const peer of await readMachineList()) {
      if (closed) return;
      if (peer.self || !isTurnProfile(peer.profile)) continue;
      const dir = busSpoolDir(peer.name);
      // Taking a file out is an event too, and a `.tmp` is not mail yet.
      watchMail(dir, peer.name, (name) => name === null || (BUS_ID_RE.test(name) && existsSync(join(dir, name))));
    }
  })();

  return {
    close: async () => {
      closed = true;
      for (const w of watchers) w.close();
      await running;
    },
  };
}
