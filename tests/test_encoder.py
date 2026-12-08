import sys
import unittest
from pathlib import Path
from unittest.mock import patch
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "camera"))
import encoder

class EncoderTests(unittest.TestCase):
    def test_matches_onvif_profile(self):
        args = encoder.ffmpeg_args("rtsp://example/camera")
        expected = {"-framerate": "5", "-vf": "scale=1280:720",
                    "-c:v": "libx264", "-g": "10", "-b:v": "1000k",
                    "-profile:v": "baseline", "-rtsp_transport": "tcp"}
        for option, val in expected.items():
            self.assertEqual(args[args.index(option) + 1], val)
        self.assertIn("-an", args)

    @patch("encoder.urllib.request.urlopen")
    def test_jpeg_validation(self, urlopen):
        read = urlopen.return_value.__enter__.return_value.read
        read.return_value = b"\xff\xd8abc"
        self.assertEqual(encoder.read_jpeg("http://example/snapshot"), b"\xff\xd8abc")
        read.return_value = b"not a jpeg"
        with self.assertRaises(ValueError):
            encoder.read_jpeg("http://example/snapshot")
