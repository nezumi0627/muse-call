#!/usr/bin/env python3
"""Generate / rotate the Muse Call auth token (token.txt, mode 600).

The value is NOT printed by default. Use --show only when you need to
paste it into the Space front-end config; anyone holding it can use
the voice server, so treat it like a password. Rotating = run this
again and restart the server (existing connections keep working until
they reconnect, since the token is read at server start).
"""

import argparse
import os
import secrets
from pathlib import Path


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--file", default=str(Path(__file__).resolve().parent / "token.txt"))
    ap.add_argument("--show", action="store_true",
                    help="print the token (needed once to configure the front-end)")
    args = ap.parse_args()
    token = secrets.token_urlsafe(32)
    path = Path(args.file)
    path.write_text(token + "\n")
    os.chmod(path, 0o600)
    print(f"token written to {path} (mode 600)")
    if args.show:
        print(token)


if __name__ == "__main__":
    main()
