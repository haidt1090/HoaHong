import os
import re
import secrets
import sqlite3
import unicodedata
from contextlib import contextmanager
from pathlib import Path
from uuid import uuid4

from bs4 import BeautifulSoup
from flask import Flask, abort, flash, redirect, render_template, request, session, url_for
from markupsafe import Markup
from werkzeug.security import check_password_hash, generate_password_hash

from convert import clean_html, convert, ConversionError

app = Flask(__name__, static_url_path="/hd/static")
app.config["MAX_CONTENT_LENGTH"] = 12 * 1024 * 1024
app.config["MAX_FORM_MEMORY_SIZE"] = 12 * 1024 * 1024
app.config.update(
    SECRET_KEY=os.environ.get("HD_SECRET_KEY") or secrets.token_hex(32),
    SESSION_COOKIE_PATH="/hd/",
    SESSION_COOKIE_SAMESITE="Lax",
    SESSION_COOKIE_SECURE=os.environ.get("HD_SECURE_COOKIE") == "1",
)
ADMIN_USERNAME = "admin"
LOCAL_HOSTS = {"127.0.0.1", "localhost", "::1"}
host = os.environ.get("HD_HOST", "127.0.0.1")
data = Path(os.environ.get("HD_DATA", Path(__file__).parent / "data"))
data.mkdir(parents=True, exist_ok=True)
database = data / "documents.sqlite3"


def search_key(value):
    normalized = unicodedata.normalize("NFD", value.casefold().replace("đ", "d"))
    return "".join(c for c in normalized if not unicodedata.combining(c))


@contextmanager
def connect():
    con = sqlite3.connect(database)
    try:
        con.row_factory = sqlite3.Row
        with con:
            yield con
    finally:
        con.close()


with connect() as con:
    con.execute("""CREATE TABLE IF NOT EXISTS documents (
        slug TEXT PRIMARY KEY, title TEXT NOT NULL, kind TEXT NOT NULL,
        html TEXT NOT NULL, search_text TEXT NOT NULL,
        created TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    )""")
    con.execute("""CREATE TABLE IF NOT EXISTS admin_account (
        username TEXT PRIMARY KEY, password_hash TEXT NOT NULL,
        password_version INTEGER NOT NULL DEFAULT 1
    )""")
    initial_password = os.environ.get("HD_ADMIN_PASSWORD") or ("admin" if host in LOCAL_HOSTS else "")
    if initial_password and not con.execute(
        "SELECT 1 FROM admin_account WHERE username = ?", (ADMIN_USERNAME,)
    ).fetchone():
        con.execute(
            "INSERT OR IGNORE INTO admin_account (username, password_hash) VALUES (?, ?)",
            (ADMIN_USERNAME, generate_password_hash(initial_password)),
        )


def get_admin_account():
    with connect() as con:
        return con.execute(
            "SELECT password_hash, password_version FROM admin_account WHERE username = ?",
            (ADMIN_USERNAME,),
        ).fetchone()


@app.after_request
def headers(response):
    response.headers["Content-Security-Policy"] = (
        "default-src 'none'; style-src 'self'; script-src 'self'; img-src 'self' data:; "
        "form-action 'self'; frame-ancestors 'none'; base-uri 'none'"
    )
    response.headers["X-Content-Type-Options"] = "nosniff"
    return response


@app.context_processor
def forms():
    def csrf_token():
        if "csrf" not in session:
            session["csrf"] = secrets.token_urlsafe(32)
        return session["csrf"]

    return {"csrf_token": csrf_token}


@app.before_request
def protect_forms():
    if session.get("admin"):
        account = get_admin_account()
        if not account or session.get("password_version") != account["password_version"]:
            session.clear()
    if request.method == "POST":
        expected = session.get("csrf")
        supplied = request.form.get("csrf", "")
        if not expected or not secrets.compare_digest(expected.encode(), supplied.encode()):
            abort(403)


@app.route("/hd/dang-nhap", methods=["GET", "POST"])
def login():
    if session.get("admin"):
        return redirect(url_for("library"))
    if request.method == "GET":
        return render_template("login.html")
    username = request.form.get("username", "").strip()
    password = request.form.get("password", "")
    account = get_admin_account()
    if username != ADMIN_USERNAME or not account or not check_password_hash(account["password_hash"], password):
        return render_template("login.html", username=username, error="Tên đăng nhập hoặc mật khẩu chưa đúng."), 401
    session.clear()
    session.update(admin=True, password_version=account["password_version"])
    return redirect(url_for("library"), 303)


@app.post("/hd/dang-xuat")
def logout():
    session.clear()
    return redirect(url_for("library"), 303)


def require_admin():
    if not session.get("admin"):
        abort(403)


@app.route("/hd/doi-mat-khau", methods=["GET", "POST"])
def change_password():
    require_admin()
    if request.method == "GET":
        return render_template("password.html")

    current = request.form.get("current_password", "")
    new_password = request.form.get("new_password", "")
    confirmation = request.form.get("confirm_password", "")
    account = get_admin_account()
    if not account or session["password_version"] != account["password_version"]:
        session.clear()
        abort(403)
    if not check_password_hash(account["password_hash"], current):
        return render_template("password.html", error="Mật khẩu hiện tại chưa đúng."), 400
    if not new_password or new_password != confirmation:
        return render_template("password.html", error="Nhập mật khẩu mới và xác nhận trùng khớp."), 400
    with connect() as con:
        changed = con.execute(
            """UPDATE admin_account
               SET password_hash = ?, password_version = password_version + 1
               WHERE username = ? AND password_version = ?""",
            (generate_password_hash(new_password), ADMIN_USERNAME, account["password_version"]),
        ).rowcount
    if not changed:
        session.clear()
        abort(403)
    session.clear()
    session.update(admin=True, password_version=account["password_version"] + 1)
    flash("Đã đổi mật khẩu.")
    return redirect(url_for("change_password"), 303)


@app.get("/")
def home():
    return redirect(url_for("library"))


@app.get("/hd/")
def library():
    query = request.args.get("q", "").strip()[:200]
    with connect() as con:
        docs = con.execute(
            "SELECT slug, title, kind, created, search_text FROM documents ORDER BY created DESC, rowid DESC"
        ).fetchall()
    terms = search_key(query).split()
    docs = [doc for doc in docs if all(term in doc["search_text"] for term in terms)]
    return render_template("library.html", docs=docs, q=query)


@app.route("/hd/tai-len", methods=["GET", "POST"])
def upload():
    require_admin()
    if request.method == "GET":
        return render_template("upload.html", title="")
    if request.headers.get("Sec-Fetch-Site") == "cross-site":
        abort(403)
    file = request.files.get("file")
    title = request.form.get("title", "").strip()
    if not file or not file.filename:
        return render_template("upload.html", title=title, error="Chọn một file Word hoặc Excel."), 400
    source = Path(file.filename.replace(chr(92), "/"))
    title = title or source.stem
    if len(title) > 160:
        return render_template("upload.html", title=title, error="Tiêu đề dài tối đa 160 ký tự."), 400
    kind = source.suffix.lower()
    try:
        html, plain = convert(file.read(), kind)
    except ConversionError as exc:
        return render_template("upload.html", title=title, error=str(exc)), 400
    slug = insert_document(title, kind[1:].upper(), html, plain)
    return redirect(url_for("article", slug=slug), 303)


def insert_document(title, kind, html, plain):
    stem = re.sub(r"[^a-z0-9]+", "-", search_key(title)).strip("-")[:65] or "tai-lieu"
    slug = f"{stem}-{uuid4().hex[:12]}"
    with connect() as con:
        con.execute(
            "INSERT INTO documents (slug, title, kind, html, search_text) VALUES (?, ?, ?, ?, ?)",
            (slug, title, kind, html, search_key(f"{title} {plain}")),
        )
    return slug


@app.get("/hd/tai-lieu/<slug>")
def article(slug):
    doc = get_document(slug)
    soup = BeautifulSoup(doc["html"], "html.parser")
    headings = []
    for i, heading in enumerate(soup.find_all(["h2", "h3", "h4", "h5", "h6"]), 1):
        heading["id"] = f"muc-{i}"
        headings.append((heading["id"], heading.get_text(" ", strip=True), heading.name))
    return render_template("article.html", doc=doc, headings=headings, content=Markup(str(soup)))


def get_document(slug):
    with connect() as con:
        doc = con.execute("SELECT * FROM documents WHERE slug = ?", (slug,)).fetchone()
    if doc is None:
        abort(404)
    return doc


@app.route("/hd/tai-lieu/<slug>/sua", methods=["GET", "POST"])
def edit(slug):
    require_admin()
    doc = get_document(slug)
    if request.method == "GET":
        return render_template("editor.html", doc=doc, title=doc["title"], content=Markup(doc["html"]))
    return save_article(doc)


@app.route("/hd/soan-bai", methods=["GET", "POST"])
def create():
    require_admin()
    if request.method == "GET":
        return render_template("editor.html", doc=None, title="", content="")
    return save_article(None)


def save_article(doc):
    title = request.form.get("title", "").strip()
    html = clean_html(request.form.get("html", ""))
    soup = BeautifulSoup(html, "html.parser")
    plain = soup.get_text(" ", strip=True)
    if not title or len(title) > 160 or (not plain and not soup.find("img", src=True)):
        return render_template(
            "editor.html", doc=doc, title=title, content=Markup(html),
            error="Nhập tiêu đề tối đa 160 ký tự và nội dung bài viết.",
        ), 400
    if doc is None:
        slug = insert_document(title, "HTML", html, plain)
    else:
        slug = doc["slug"]
        with connect() as con:
            changed = con.execute(
                "UPDATE documents SET title = ?, html = ?, search_text = ? WHERE slug = ?",
                (title, html, search_key(f"{title} {plain}"), slug),
            ).rowcount
        if not changed:
            abort(404)
    return redirect(url_for("article", slug=slug), 303)


@app.post("/hd/tai-lieu/<slug>/xoa")
def delete(slug):
    require_admin()
    with connect() as con:
        con.execute("DELETE FROM documents WHERE slug = ?", (slug,))
    return redirect(url_for("library"), 303)


@app.errorhandler(413)
def too_large(_):
    return render_template("upload.html", title="", error="File vượt giới hạn tải lên 12 MB."), 413


@app.errorhandler(404)
def missing(_):
    return render_template("base.html", page_title="Không tìm thấy tài liệu"), 404


@app.errorhandler(403)
def forbidden(_):
    return render_template("base.html", page_title="Bạn cần đăng nhập quản trị"), 403


if __name__ == "__main__":
    from waitress import serve

    port = int(os.environ.get("HD_PORT", "8080"))
    print(f"Serving http://{host}:{port}/hd/", flush=True)
    serve(app, host=host, port=port, max_request_body_size=13 * 1024 * 1024)
