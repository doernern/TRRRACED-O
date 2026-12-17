import io
import os
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "app"))
import server  # noqa: E402


class EthicalReviewFileTests(unittest.TestCase):
    def test_upload_and_download_pdf_using_the_stored_path(self):
        pdf = b"%PDF-1.7\n%%EOF\n"
        with TemporaryDirectory() as folder, patch.dict(os.environ, {"APP_MODE": "auto"}), \
                patch.dict(server.app.config, {"ETHICAL_REVIEW_DIR": Path(folder)}):
            client = server.app.test_client()
            paths = []
            for name in ("review.pdf", "renamed.pdf"):
                upload = client.post("/api/ethical-review-files", data={"pdf": (io.BytesIO(pdf), name)})
                self.assertEqual(upload.status_code, 201)
                paths.append(upload.get_json()["path"])

            self.assertEqual(paths[0], paths[1])
            stored, = Path(folder).iterdir()
            self.assertEqual(stored.read_bytes(), pdf)
            with client.get(paths[0]) as download:
                self.assertEqual(download.status_code, 200)
                self.assertEqual(download.data, pdf)
                self.assertEqual(download.mimetype, "application/pdf")
                self.assertTrue(download.headers["Content-Disposition"].startswith("attachment;"))
            self.assertEqual(client.get("/api/ethical-review-files/unknown.pdf").status_code, 404)

    def test_invalid_upload_creates_no_file(self):
        with TemporaryDirectory() as folder, patch.dict(os.environ, {"APP_MODE": "auto"}), \
                patch.dict(server.app.config, {"ETHICAL_REVIEW_DIR": Path(folder)}), \
                patch.object(server, "MAX_STUDY_PDF_SIZE", 32):
            client = server.app.test_client()
            for data, status in ((b"not a PDF", 400), (b"%PDF-1.7\n" + b"x" * 32, 413)):
                upload = client.post("/api/ethical-review-files", data={"pdf": (io.BytesIO(data), "review.pdf")})
                self.assertEqual(upload.status_code, status)
            self.assertEqual(list(Path(folder).iterdir()), [])

    def test_participant_information_shares_the_volume_and_has_its_own_paths(self):
        pdf = b"%PDF-1.7\n%%EOF\n"
        with TemporaryDirectory() as folder, patch.dict(os.environ, {"APP_MODE": "auto"}), \
                patch.dict(server.app.config, {"ETHICAL_REVIEW_DIR": Path(folder)}):
            client = server.app.test_client()
            url = "/api/participant-information-files"
            upload = client.post(url, data={"pdf": (io.BytesIO(pdf), "briefing.pdf")})
            self.assertEqual(upload.status_code, 201)
            path = upload.get_json()["path"]
            self.assertTrue(path.startswith(url + "/"))
            filename = path.rsplit("/", 1)[-1]
            self.assertEqual((Path(folder) / "participant-information" / filename).read_bytes(), pdf)
            with client.get(path) as download:
                self.assertEqual(download.data, pdf)
            self.assertEqual(client.get(f"/api/ethical-review-files/{filename}").status_code, 404)
