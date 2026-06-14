import json
import pathlib
import tempfile
import unittest
from unittest import mock

from PIL import Image

import server


class ServerTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.root = pathlib.Path(self.temporary.name).resolve()
        self.originals = {
            "ASSET_DIR": server.ASSET_DIR,
            "PROJECT_DIR": server.PROJECT_DIR,
            "VERSION_DIR": server.VERSION_DIR,
            "PROVIDER_FILE": server.PROVIDER_FILE,
            "SECRET_FILE": server.SECRET_FILE,
            "DATABASE_FILE": server.DATABASE_FILE,
            "MAX_PENDING_JOBS": server.MAX_PENDING_JOBS,
        }
        server.ASSET_DIR = self.root / "assets"
        server.PROJECT_DIR = self.root / "projects"
        server.VERSION_DIR = self.root / "versions"
        server.PROVIDER_FILE = self.root / "providers.enc"
        server.SECRET_FILE = self.root / ".secret"
        server.DATABASE_FILE = self.root / "state.sqlite3"
        server.ASSET_DIR.mkdir()
        server.PROJECT_DIR.mkdir()
        server.VERSION_DIR.mkdir()
        server.init_database()

    def tearDown(self):
        with server.JOBS_LOCK:
            server.JOBS.clear()
        for name, value in self.originals.items():
            setattr(server, name, value)
        self.temporary.cleanup()

    def add_image(self, name, color):
        target = server.ASSET_DIR / name
        Image.new("RGBA", (8, 6), color).save(target)
        return f"/assets/{name}"

    def test_safe_identifier(self):
        self.assertEqual(server.safe_identifier("project-123_ok"), "project-123_ok")
        self.assertEqual(server.safe_identifier("../secret.json"), "")
        self.assertEqual(server.safe_identifier("bad/value"), "")

    def test_image_upscale_and_collage(self):
        first = self.add_image("first.png", "#ff0000")
        second = self.add_image("second.png", "#0000ff")
        upscale = server.process_image({"operation": "upscale", "image": first, "scale": 2})
        self.assertEqual((upscale["width"], upscale["height"]), (16, 12))
        collage = server.process_image({
            "operation": "collage", "images": [first, second], "columns": 2, "gap": 4,
        })
        self.assertEqual(collage["width"], 28)
        self.assertEqual(collage["height"], 14)
        self.assertTrue((server.ASSET_DIR / pathlib.Path(collage["url"]).name).is_file())

    def test_image_edit_crop_rotate_and_adjust(self):
        source = self.add_image("editable.png", "#336699")
        edited = server.process_image({
            "operation": "edit", "image": source, "cropAspect": "1:1", "rotate": 90,
            "flip": "horizontal", "brightness": 1.1, "contrast": 1.2, "saturation": .8,
        })
        self.assertEqual((edited["width"], edited["height"]), (6, 6))
        self.assertTrue((server.ASSET_DIR / pathlib.Path(edited["url"]).name).is_file())

    def test_provider_file_is_encrypted(self):
        server.save_providers({"openai": {"apiUrl": "https://example.test", "apiKey": "top-secret-key"}})
        raw = server.PROVIDER_FILE.read_bytes()
        self.assertNotIn(b"top-secret-key", raw)
        self.assertEqual(server.load_providers()["openai"]["apiKey"], "top-secret-key")

    def test_agnes_connection_falls_back_to_completion_probe(self):
        providers = {"agnes": {"apiUrl": "https://apihub.agnes-ai.com", "apiKey": "saved-key"}}
        with mock.patch.object(server, "load_providers", return_value=providers), \
                mock.patch.object(server, "request_json_get", side_effect=server.ProviderError("not found", 404)), \
                mock.patch.object(server, "request_json", return_value={"choices": [{"message": {"content": "ok"}}]}) as post:
            result = server.test_provider("agnes")
        self.assertTrue(result["ok"])
        self.assertEqual(result["probe"], "completion")
        self.assertEqual(post.call_args.args[0], "https://apihub.agnes-ai.com/v1/chat/completions")
        self.assertEqual(post.call_args.args[1]["model"], "agnes-2.0-flash")

    def test_provider_connection_uses_unsaved_input_values(self):
        providers = {"openai": {"apiUrl": "https://saved.test/v1", "apiKey": "saved-key"}}
        with mock.patch.object(server, "load_providers", return_value=providers), \
                mock.patch.object(server, "request_json_get", return_value={"data": []}) as get:
            result = server.test_provider("openai", {"apiUrl": "https://draft.test/v1", "apiKey": "draft-key"})
        self.assertTrue(result["ok"])
        get.assert_called_once_with("https://draft.test/v1/models", "draft-key")

    def test_agnes_generation_uses_versioned_url_and_model(self):
        providers = {"agnes": {"apiUrl": "https://apihub.agnes-ai.com", "apiKey": "saved-key"}}
        response = {"choices": [{"message": {"content": "生成成功"}}]}
        with mock.patch.object(server, "load_providers", return_value=providers), \
                mock.patch.object(server, "request_json", return_value=response) as post:
            result = server.generate({"kind": "text", "provider": "agnes", "model": "gpt-4.1-mini", "prompt": "测试"})
        self.assertEqual(result["text"], "生成成功")
        self.assertEqual(post.call_args.args[0], "https://apihub.agnes-ai.com/v1/chat/completions")
        self.assertEqual(post.call_args.args[1]["model"], "agnes-2.0-flash")

    def test_agnes_rejects_unsupported_image_generation(self):
        providers = {"agnes": {"apiUrl": "https://apihub.agnes-ai.com", "apiKey": "saved-key"}}
        with mock.patch.object(server, "load_providers", return_value=providers):
            with self.assertRaises(server.ProviderError) as context:
                server.generate({"kind": "image", "provider": "agnes", "model": "gpt-image-1", "prompt": "测试"})
        self.assertEqual(context.exception.status, 400)
        self.assertIn("仅支持文本", str(context.exception))

    def test_completion_text_supports_content_parts(self):
        result = {"choices": [{"message": {"content": [{"type": "text", "text": "第一段"}, {"type": "text", "text": "第二段"}]}}]}
        self.assertEqual(server.extract_completion_text(result), "第一段\n第二段")

    def test_project_version_archive(self):
        project_id = "project-test"
        target = self.root / "project.json"
        previous = {"id": project_id, "name": "Before", "data": {"pages": []}}
        target.write_text(json.dumps(previous), "utf-8")
        replacement = json.dumps({**previous, "name": "After"}).encode()
        server.archive_project_version(project_id, target, replacement)
        versions = list((server.VERSION_DIR / project_id).glob("*.json"))
        self.assertEqual(len(versions), 1)
        self.assertEqual(json.loads(versions[0].read_text("utf-8"))["name"], "Before")

    def test_sessions_persist_and_expire(self):
        server.save_session("token-one", server.time.time() + 60)
        self.assertTrue(server.validate_session("token-one"))
        self.assertFalse(server.validate_session("wrong-token"))
        server.delete_session("token-one")
        self.assertFalse(server.validate_session("token-one"))

    def test_job_round_trip(self):
        job = {
            "id": "job-one", "kind": "image", "status": "success", "progress": 100,
            "createdAt": 10.0, "startedAt": 11.0, "finishedAt": 12.0,
            "payload": {"operation": "upscale"}, "result": {"ok": True}, "error": "",
        }
        server.persist_job(job)
        restored = server.load_persisted_job("job-one")
        self.assertEqual(restored["status"], "success")
        self.assertEqual(restored["payload"]["operation"], "upscale")
        self.assertEqual(restored["result"], {"ok": True})

    def test_job_queue_limit(self):
        server.MAX_PENDING_JOBS = 1
        with server.JOBS_LOCK:
            server.JOBS.clear()
            server.JOBS["busy"] = {"id": "busy", "status": "running", "createdAt": 1.0}
        with self.assertRaises(server.ProviderError) as context:
            server.start_job("image", {"operation": "upscale"})
        self.assertEqual(context.exception.status, 429)
        with server.JOBS_LOCK:
            server.JOBS.clear()

    def test_asset_metadata_round_trip(self):
        self.add_image("asset.png", "#00ff00")
        value = server.save_asset_metadata("asset.png", display_name="产品图.png", tags=["产品", "主图"], favorite=True)
        self.assertEqual(value["displayName"], "产品图.png")
        self.assertEqual(value["tags"], ["产品", "主图"])
        row = server.asset_metadata_map()["asset.png"]
        self.assertEqual(row["favorite"], 1)

    def test_project_revision_changes_with_content(self):
        first = {"id": "p", "name": "A", "createdAt": "1", "updatedAt": "2", "data": {"nodes": []}}
        second = {**first, "data": {"nodes": [{"id": "n"}]}}
        self.assertNotEqual(server.project_revision(first), server.project_revision(second))
        self.assertEqual(server.normalize_project_record(first)["revision"], server.project_revision(first))

    def test_share_tokens_and_asset_scope(self):
        project_id = "shared-project"
        project = {"id": project_id, "name": "Share", "data": {"nodes": [
            {"id": "a", "mediaUrl": "/assets/allowed.png"},
            {"id": "b", "mediaUrl": "https://example.test/external.png"},
        ]}}
        (server.PROJECT_DIR / f"{project_id}.json").write_text(json.dumps(project), "utf-8")
        token, expires_at = server.create_share(project_id, 7)
        loaded = server.load_share(token)
        self.assertEqual(loaded["project_id"], project_id)
        self.assertGreater(expires_at, server.time.time())
        self.assertEqual(server.referenced_asset_names(project["data"]), {"allowed.png"})
        project["data"]["tasks"] = [{"id": "private-task"}]
        project["data"]["nodes"][0].update({"provider": "secret-provider", "model": "private-model", "error": "private-error"})
        public = server.public_share_project(project)
        self.assertEqual(public["data"]["tasks"], [])
        self.assertNotIn("provider", public["data"]["nodes"][0])
        self.assertNotIn("model", public["data"]["nodes"][0])
        self.assertNotIn("error", public["data"]["nodes"][0])
        server.delete_project_shares(project_id)
        self.assertIsNone(server.load_share(token))


if __name__ == "__main__":
    unittest.main()
