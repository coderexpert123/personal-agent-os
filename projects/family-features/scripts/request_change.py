#!/usr/bin/env python3
"""Handle a family member's change request by handing it off to the operator.

This script is invoked via `run.sh request_change` and creates an upkeep alert
that the operator can act on. When the operator replies, the change can be built.

Usage:
    request_change.py --subject "<few words>" --wanted "<what they asked, in their words, and why>"

The script:
1. Validates subject and wanted text
2. Checks if upkeep is enabled (operator link exists)
3. Calls upkeep_handover.hand_over to store the alert
4. Prints SENT, ALREADY SENT, or an error message
"""
from __future__ import annotations

import sys
import os

# Add the voice-inbox scripts to the path so we can import upkeep_handover and machine_noise
sys.path.insert(0, os.path.join(os.path.dirname(os.path.realpath(__file__)), '..', '..', 'voice-inbox', 'scripts'))

from upkeep_handover import enabled, hand_over
import machine_noise


def main():
    """Main entry point for the change request script."""
    # Parse command-line arguments
    args = sys.argv[1:]

    subject = None
    wanted = None

    i = 0
    while i < len(args):
        if args[i] == "--subject" and i + 1 < len(args):
            subject = args[i + 1]
            i += 2
        elif args[i] == "--wanted" and i + 1 < len(args):
            wanted = args[i + 1]
            i += 2
        else:
            i += 1

    # Validate subject
    if not subject or not subject.strip():
        print("NOT SENT: empty subject")
        sys.exit(2)

    # Validate wanted
    if not wanted or not wanted.strip():
        print("NOT SENT: empty wanted")
        sys.exit(2)

    subject = subject.strip()
    wanted = wanted.strip()

    # PA_HOME: env var or default to ~/.pa
    pa_home = os.environ.get("PA_HOME", os.path.join(os.path.expanduser("~"), ".pa"))

    # Check if upkeep is enabled for this account
    if not enabled(pa_home):
        print("NOT SENT: this account has no link to the operator.")
        sys.exit(1)

    # Generate title: "Change request: <subject>"
    title = f"Change request: {subject}"

    # Call upkeep_handover.hand_over
    # The row is machine_noise.upkeep("family-features", title)
    row = machine_noise.upkeep("family-features", title)

    if row is None:
        # No matching upkeep row - this shouldn't happen if the UPKEEP_CARDS entry was added
        print("NOT SENT: no upkeep row matched the title")
        sys.exit(1)

    try:
        result = hand_over(
            pa_home=pa_home,
            skill="family-features",
            title=title,
            text=wanted,
            row=row,
        )
        # Check if it was already sent (repeat)
        if result.get("repeat"):
            print("ALREADY SENT")
        else:
            print("SENT")
    except OSError as e:
        print(f"NOT SENT: {e}")
        sys.exit(1)


if __name__ == "__main__":
    main()
