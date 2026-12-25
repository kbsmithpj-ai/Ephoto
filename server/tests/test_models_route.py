import time

from fastapi.testclient import TestClient


def test_model_addons(tmp_path, monkeypatch):
    monkeypatch.setenv("EPHOTO_HOME", str(tmp_path))
    from ephoto.retouch import modelstore
    from _server_fakes import fakes
    from ephoto.app import create_app
    calls = []

    def fake(name, progress=None):
        calls.append(name)
        progress(5, 10)
        raise RuntimeError("The download did not match the expected file, so it was discarded. Try again.")
    monkeypatch.setattr(modelstore, "download_model", fake)
    with TestClient(create_app(tmp_path / "home", 8720, backends=fakes()), base_url="http://127.0.0.1:8720") as c:
        ms = {m["name"]: m for m in c.get("/api/models").json()}
        assert ms["u2netp"]["installed"] and not ms["lama"]["installed"]
        assert c.post("/api/models/nope/download").status_code == 404
        job = c.post("/api/models/lama/download").json()
        for _ in range(50):
            j = next(j for j in c.get("/api/jobs").json() if j["id"] == job["id"])
            if j["state"] != "running":
                break
            time.sleep(0.02)
        assert j["state"] == "error" and "did not match" in j["message"] and calls == ["lama"]
