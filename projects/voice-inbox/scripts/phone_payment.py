"""Does the operator's yes cover this payment press? (operator, 27 Dec 2026)

phone_control.py asks here before a tap, a sideways swipe, Enter or an answer to live
mode. A press that pays goes through only when the approved purpose reads
"pay Rs 450 to Ravi Kumar" and the screen shows that name and that amount.
Which presses pay is told by fixed words, so a button that says neither "pay" nor
anything like it, on a screen that shows no money, is not recognised.
"""

from __future__ import annotations

import re

Amount = tuple[str, int]  # currency, hundredths

_SIGNS = {"₹": "INR", "rs": "INR", "inr": "INR", "rupee": "INR", "rupees": "INR", "$": "USD", "usd": "USD",
          "€": "EUR", "eur": "EUR", "£": "GBP", "gbp": "GBP"}
_TIMES = {"k": 1_000, "thousand": 1_000, "lakh": 100_000, "lakhs": 100_000, "lac": 100_000, "l": 100_000,
          "m": 1_000_000, "mn": 1_000_000, "million": 1_000_000, "cr": 10_000_000, "crore": 10_000_000, "crores": 10_000_000}
_NUMBER = r"\d[\d,]*(?:\.\d+)?"
_MANY = r"(?:\s?(?:thousand|lakhs?|lac|million|mn|crores?|cr|[klm])\b)?"
AMOUNT = re.compile(rf"(?:₹|\$|€|£|\b(?:rs|inr|usd|eur|gbp)\b\.?)\s*{_NUMBER}{_MANY}"
                    rf"|\b{_NUMBER}{_MANY}\s?(?:rupees?|rs|inr|usd|eur|gbp)\b", re.I)

# These words on a button pay wherever it stands.
PAYS = re.compile(r"\b(pay|paying|buy|purchase|check ?out|transfer|place (?:the |your |my )?order|order now|donate|"
                  r"recharge|top up|add money|send money|subscribe)\b", re.I)
# These, or no words at all, pay when the button or a screen about money shows an amount.
MAY_PAY = re.compile(r"\b(send|confirm|continue|proceed|next|submit|order|book|reserve|accept|agree|allow|approve|"
                     r"authori[sz]e|done|ok|okay|yes|swipe|slide|place)\b", re.I)
MONEY_SCREEN = re.compile(r"\b(pay|payment|payments|paying|payable|upi|bank|a/c|checkout|total|bill|wallet|debit|credit|"
                          r"transfer|price|fare)\b", re.I)

_APPROVED = re.compile(rf"\b(?:pay|send|transfer)\s+({AMOUNT.pattern})\s+to\s+(.+)$", re.I)
_PAYEE_ENDS = re.compile(r"\s+(?:for|using|via|from|on|in|with|and|by)\s+|[,;(]", re.I)
_NOBODY = {"him", "her", "them", "me", "it", "someone", "the", "shop", "seller", "person", "contact", "merchant", "a"}

FORM = '"pay Rs 450 to Ravi Kumar", with the exact amount and the name as the app shows it'


def amounts(text: str) -> set[Amount]:
    found = set()
    for match in AMOUNT.finditer(text):
        raw = match.group(0)
        number = re.search(_NUMBER, raw)
        words = re.findall(r"[a-z]+|[₹$€£]", raw.lower())
        sign = next(_SIGNS[w] for w in words if w in _SIGNS)
        times = next((_TIMES[w] for w in words if w in _TIMES), 1)
        found.add((sign, round(float(number.group(0).replace(",", "")) * times * 100)))
    return found


def words(text: str) -> list[str]:
    return re.findall(r"\w+", text.casefold())


def approved(purpose: str) -> tuple[Amount, list[str]] | None:
    """The one payment this purpose names: how much, and the payee's name in words."""
    match = _APPROVED.search(purpose)
    if not match or len(amounts(purpose)) != 1:
        return None
    payee = words(_PAYEE_ENDS.split(match.group(2), maxsplit=1)[0])
    if len("".join(payee)) < 2 or all(w in _NOBODY for w in payee):
        return None
    return next(iter(amounts(match.group(1)))), payee


def names_money(purpose: str) -> bool:
    return bool(PAYS.search(purpose) or amounts(purpose))


def pays(label: str, screen: str) -> bool:
    if PAYS.search(label):
        return True
    if label.strip() and not MAY_PAY.search(label):
        return False
    return bool(amounts(label) or (amounts(screen) and MONEY_SCREEN.search(screen)))


def shown(payee: list[str], text: str) -> bool:
    there = words(text)
    return any(there[i:i + len(payee)] == payee for i in range(len(there)))


def covered(is_payment: bool, yes: Amount | None, payee_shown: bool, on_button: set[Amount], on_screen: set[Amount]) -> bool:
    """The rule itself. An amount on the button must be the approved one; without one there,
    the approved amount must be on the screen and be the largest shown."""
    if not is_payment:
        return True
    if yes is None or not payee_shown:
        return False
    if on_button:
        return on_button == {yes}
    return yes in on_screen and all(sign == yes[0] and value <= yes[1] for sign, value in on_screen)


def refusal(purpose: str, label: str, screen: str) -> str | None:
    """Why this press may not be made, or None when it may."""
    yes = approved(purpose)
    named = yes is not None and shown(yes[1], label + " " + screen)
    if covered(pays(label, screen), yes and yes[0], named, amounts(label), amounts(screen)):
        return None
    if yes is None:
        return ("this looks like a payment, and the yes names no payment. Nothing was pressed. End this session and "
                f"ask again with a purpose like {FORM}, or leave the press to the operator")
    return ("this looks like a payment, and the screen does not show the approved amount "
            "as the one to pay, or not the approved name. Nothing was pressed. Leave the press to the operator"
            if named else
            "this looks like a payment, and the approved name is not on the screen. Nothing was pressed. "
            "Leave the press to the operator")
