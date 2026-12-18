import unittest
from pathlib import Path
from worker import cmd, validate_tuning

class TuningTests(unittest.TestCase):
    def test_argv_keeps_service_owned_paths_and_values(self):
        argv = cmd(Path("xxl"), Path("input.wav"), Path("scratch"), Path("models"), "en",
                   {"task":"translate","standard":True,"initial_prompt":"--literal","ff_track":2})
        self.assertIn("--initial_prompt=--literal", argv)
        self.assertIn("--standard", argv)
        self.assertNotIn("--ff_track", argv)
        self.assertEqual(argv[argv.index("--task")+1], "translate")
        self.assertEqual(argv[argv.index("--output_format")+1], "srt")
        self.assertEqual(argv[argv.index("--output_dir")+1], "scratch")
        self.assertEqual(argv[argv.index("--device")+1], "cuda")

    def test_reject_invalid_settings(self):
        for bad in ({"output_dir":"elsewhere"},{"threads":200},{"beam_size":2.5},
                    {"word_timestamps":"false"},{"standard":True,"standard_asia":True},
                    {"initial_prompt":"hello\nbye"},{"clip_timestamps":"not timestamps"}):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                validate_tuning(bad)
