import pytest
from _server_fakes import fakes
from starlette.testclient import TestClient

from ephoto.app import create_app

PORT = 8720


@pytest.fixture
def client(tmp_path):
    with TestClient(create_app(tmp_path / "h", PORT, backends=fakes()), base_url=f"http://127.0.0.1:{PORT}") as c:
        yield c


@pytest.mark.parametrize("host,ok", [("127.0.0.1:8720", True), ("localhost:8720", True), ("LOCALHOST:8720", True), ("evil.com", False), ("evil.com:8720", False),
                                     ("127.0.0.1:9999", False), ("127.0.0.1", False), ("127.0.0.1.evil.com:8720", False), ("localhost:5173", False)])
def test_host(client, host, ok):
    assert client.get("/api/ping", headers={"host": host}).status_code == (200 if ok else 403)
    assert client.get("/", headers={"host": host}).status_code in ((200, 503) if ok else (403,))


@pytest.mark.parametrize("origin,ok", [(None, True), ("http://127.0.0.1:8720", True), ("http://localhost:8720", True), ("https://evil.com", False),
                                       ("null", False), ("http://localhost:5173", False), ("https://127.0.0.1:8720", False), ("http://localhost:8720.evil.com", False)])
def test_origin(client, origin, ok):
    r = client.patch("/api/settings", json={"x": 1}, headers={"origin": origin} if origin else {})
    assert r.status_code == (200 if ok else 403)
    assert ok or "refused" in r.json()["detail"]
    assert client.get("/api/config").json()["settings"] == ({"x": 1} if ok else {})


def test_fetch_metadata(client):
    assert client.get("/api/photos", headers={"sec-fetch-site": "same-origin"}).status_code == 200
    assert client.get("/api/photos", headers={"sec-fetch-site": "cross-site", "sec-fetch-mode": "no-cors"}).status_code == 403
    assert client.get("/api/photos", headers={"sec-fetch-site": "same-site"}).status_code == 403
    assert client.get("/", headers={"sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate"}).status_code == 200


def test_dev_origin_only_with_dev(tmp_path):
    h = {"host": "localhost:5173", "origin": "http://localhost:5173"}
    with TestClient(create_app(tmp_path / "d", PORT, dev=True, backends=fakes()), base_url=f"http://127.0.0.1:{PORT}") as c:
        assert c.patch("/api/settings", json={}, headers=h).status_code == 200
        assert c.patch("/api/settings", json={}, headers={**h, "origin": "https://evil.com"}).status_code == 403


def test_static_cannot_escape(tmp_path):
    root = tmp_path / "static"
    (root / "assets").mkdir(parents=True)
    (root / "index.html").write_text("<html>app</html>")
    (root / "assets/a-1.js").write_text("1")
    (tmp_path / "secret.txt").write_text("secret")
    with TestClient(create_app(tmp_path / "h", PORT, backends=fakes(), static=root), base_url=f"http://127.0.0.1:{PORT}") as c:
        for p in ("/..%2fsecret.txt", "/%2e%2e/secret.txt", "/assets/..%2f..%2fsecret.txt", "/" + str(tmp_path / "secret.txt"), "/%00"):
            assert "secret" not in c.get(p).text
        r = c.get("/assets/a-1.js")
        assert "immutable" in r.headers["cache-control"] and r.headers["content-type"].startswith("text/javascript")
        for p in ("/", "/develop/abc", "/index.html"):
            r = c.get(p)
            assert r.text == "<html>app</html>" and r.headers["cache-control"] == "no-cache" and "frame-ancestors 'none'" in r.headers["content-security-policy"]
        assert c.get("/assets/old.js").status_code == 404
        r = c.get("/api/nothing")
        assert r.status_code == 404 and r.json()["detail"]


def test_no_websockets(client):
    from starlette.websockets import WebSocketDisconnect
    with pytest.raises(WebSocketDisconnect):
        with client.websocket_connect("/api/events"):
            pass
