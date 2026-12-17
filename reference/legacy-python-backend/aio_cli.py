#!/usr/bin/env python3
"""AIO screen CLI entrypoint."""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from aio_screen.cli import main

if __name__ == "__main__":
    main()
