"""LOCAL SMOKE TEST ONLY: serves the agent pack's AOM emulator.

The emulator is the pack's own test double (tests/aom_emulator.py): AOM's
real decision modules over in-memory storage, with any password accepted.
It lets `docker compose up` exercise the whole demo on a laptop with no
appliance. It is not AOM and is never deployed next to one.
"""
import os
import sys

AOM_APP = os.getenv("AOM_APP_DIR", "/opt/aom/operations-manager")
PACK_TESTS = os.getenv("PACK_TESTS_DIR", "/pack/tests")
os.environ.setdefault("AUTH_SECRET_KEY", "local-smoke-test-only")
sys.path[:0] = [AOM_APP, PACK_TESTS]


def create_app():
    import aom_emulator
    return aom_emulator.build()
