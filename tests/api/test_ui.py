"""Tests for the browser chat UI mounted at /ui."""

from fastapi.testclient import TestClient

from api.app import STATIC_DIR, create_app


def test_static_dir_exists_and_has_index() -> None:
    """The shipped static bundle must include the SPA shell."""
    assert STATIC_DIR.is_dir()
    assert (STATIC_DIR / "index.html").is_file()
    assert (STATIC_DIR / "app.js").is_file()
    assert (STATIC_DIR / "styles.css").is_file()


def test_ui_index_served_without_auth() -> None:
    """Loading the page must not require an API key (only the API does)."""
    app = create_app(lifespan_enabled=False)
    client = TestClient(app)
    response = client.get("/ui/", follow_redirects=False)
    assert response.status_code == 200
    assert "text/html" in response.headers.get("content-type", "")
    body = response.text
    assert "<title>Free Claude Code</title>" in body
    assert "app.js" in body


def test_ui_root_redirects_to_trailing_slash() -> None:
    """`GET /ui` should redirect to `/ui/` so StaticFiles can serve index."""
    app = create_app(lifespan_enabled=False)
    client = TestClient(app)
    response = client.get("/ui", follow_redirects=False)
    assert response.status_code in (301, 302, 307)
    assert response.headers["location"].endswith("/ui/")


def test_ui_assets_served() -> None:
    """JS and CSS bundle paths must resolve through the static mount."""
    app = create_app(lifespan_enabled=False)
    client = TestClient(app)

    js = client.get("/ui/app.js")
    assert js.status_code == 200
    assert "javascript" in js.headers.get("content-type", "")
    assert "/v1/messages" in js.text
    assert "/v1/models" in js.text

    css = client.get("/ui/styles.css")
    assert css.status_code == 200
    assert "text/css" in css.headers.get("content-type", "")


def test_ui_unknown_asset_returns_404() -> None:
    app = create_app(lifespan_enabled=False)
    client = TestClient(app)
    response = client.get("/ui/does-not-exist.txt")
    assert response.status_code == 404
