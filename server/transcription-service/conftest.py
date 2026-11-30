import os
import sys
from pathlib import Path

os.environ.setdefault("TRANSCRIPTION_SERVICE_TOKEN", "unit-test-token-0123456789")
os.environ.setdefault("TRANSCRIPTION_PROVIDER", "groq")
os.environ["GROQ_API_KEY"] = "gsk_unit_test_not_a_real_key"
sys.path.insert(0, str(Path(__file__).parent))
