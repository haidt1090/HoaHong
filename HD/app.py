import os
import re
import secrets
import sqlite3
import unicodedata
from collections import defaultdict
from contextlib import contextmanager
from pathlib import Path
from uuid import uuid4

from bs4 import BeautifulSoup
from flask import Flask, abort, flash, g, redirect, render_template, request, session, url_for
from markupsafe import Markup
from werkzeug.security import check_password_hash, generate_password_hash

from convert import clean_html, convert, editor_content, restore_editor_images, ConversionError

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
UNCATEGORIZED_FILTER = "chua-phan-muc"
UNCATEGORIZED_ID = 0
UNCATEGORIZED_NAME = "Chưa phân mục"
DEFAULT_CATEGORIES = {
    1: ("Sức khỏe", ("dinh dưỡng", "khám bệnh", "chăm sóc bệnh nhân")),
    2: ("Vật tư", ("dụng cụ y tế", "vật liệu y tế", "thiết bị y tế")),
}
PUBLIC_DOCUMENT = "d.status = 'published' AND d.archived_at IS NULL"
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
        con.execute("PRAGMA foreign_keys = ON")
        con.row_factory = sqlite3.Row
        with con:
            yield con
    finally:
        con.close()


with connect() as con:
    con.execute("BEGIN IMMEDIATE")
    con.execute("""CREATE TABLE IF NOT EXISTS categories (
        id INTEGER PRIMARY KEY, name TEXT NOT NULL, name_key TEXT NOT NULL UNIQUE
    )""")
    con.execute("""CREATE TABLE IF NOT EXISTS documents (
        slug TEXT PRIMARY KEY, title TEXT NOT NULL, kind TEXT NOT NULL,
        html TEXT NOT NULL, search_text TEXT NOT NULL,
        created TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        category_id INTEGER REFERENCES categories(id)
    )""")
    columns = {row["name"] for row in con.execute("PRAGMA table_info(documents)")}
    for column, definition in {
        "category_id": "INTEGER REFERENCES categories(id)",
        "status": "TEXT NOT NULL DEFAULT 'published' CHECK (status IN ('draft', 'published'))",
        "archived_at": "TEXT",
        "updated_at": "TEXT",
        "replacement_for": "TEXT REFERENCES documents(slug)",
        "replacement_revision": "INTEGER",
        "revision": "INTEGER NOT NULL DEFAULT 0",
    }.items():
        if column not in columns:
            con.execute(f"ALTER TABLE documents ADD COLUMN {column} {definition}")
    if not con.execute("SELECT 1 FROM categories LIMIT 1").fetchone():
        con.executemany(
            "INSERT INTO categories (id, name, name_key) VALUES (?, ?, ?)",
            [(category_id, name, search_key(name)) for category_id, (name, _) in DEFAULT_CATEGORIES.items()],
        )
    con.execute(
        "INSERT INTO categories (id, name, name_key) VALUES (?, ?, ?) ON CONFLICT(id) DO NOTHING",
        (UNCATEGORIZED_ID, UNCATEGORIZED_NAME, search_key(UNCATEGORIZED_NAME)),
    )
    con.execute("""CREATE INDEX IF NOT EXISTS documents_visible_category_idx ON documents
        (category_id) WHERE status = 'published' AND archived_at IS NULL""")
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


def get_categories():
    if "categories" not in g:
        with connect() as con:
            g.categories = con.execute(
                "SELECT id, name FROM categories WHERE id != ? ORDER BY name_key",
                (UNCATEGORIZED_ID,),
            ).fetchall()
    return g.categories


def get_uncategorized_name():
    if "uncategorized_name" not in g:
        with connect() as con:
            g.uncategorized_name = con.execute(
                "SELECT name FROM categories WHERE id = ?", (UNCATEGORIZED_ID,)
            ).fetchone()["name"]
    return g.uncategorized_name


def detect_category(title, plain):
    def words(text):
        return f" {' '.join(re.findall(r'[^\W_]+', search_key(text)))} "

    title_words = words(title)
    body_words = words(plain)
    matches_title = []
    matches_body = []
    for category in get_categories():
        initial_name, synonyms = DEFAULT_CATEGORIES.get(category["id"], (category["name"], ()))
        phrases = [words(term) for term in (category["name"], initial_name, *synonyms)]
        if any(phrase in title_words for phrase in phrases):
            matches_title.append(category["id"])
        if any(phrase in body_words for phrase in phrases):
            matches_body.append(category["id"])
    matches = matches_title or matches_body
    return matches[0] if len(matches) == 1 else None


class InvalidCategory(ValueError):
    pass


def choose_category(choice, title, plain):
    if choice == "auto":
        return detect_category(title, plain)
    if choice == "none":
        return None
    for category in get_categories():
        if str(category["id"]) == choice:
            return category["id"]
    raise InvalidCategory("Chọn một chuyên mục hợp lệ.")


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
    if session.get("admin") and response.mimetype == "text/html":
        response.headers["Cache-Control"] = "private, no-store"
    return response


@app.context_processor
def forms():
    def csrf_token():
        if "csrf" not in session:
            session["csrf"] = secrets.token_urlsafe(32)
        return session["csrf"]

    with connect() as con:
        has_uncategorized = con.execute(
            f"SELECT 1 FROM documents d WHERE {PUBLIC_DOCUMENT} AND d.category_id IS NULL LIMIT 1"
        ).fetchone() is not None
    return {
        "csrf_token": csrf_token,
        "categories": get_categories(),
        "has_uncategorized": has_uncategorized,
        "uncategorized_name": get_uncategorized_name(),
    }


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


def category_name_is_valid(name, key):
    return len(name) <= 80 and any(character.isalnum() for character in key)


@app.route("/hd/chuyen-muc", methods=["GET", "POST"])
def manage_categories():
    require_admin()
    if request.method == "GET":
        return render_template("categories.html")
    name = " ".join(request.form.get("name", "").split())
    key = search_key(name)
    if not category_name_is_valid(name, key):
        return render_template(
            "categories.html", name=name, error="Nhập tên chuyên mục từ 1 đến 80 ký tự."
        ), 400
    with connect() as con:
        created = con.execute(
            "INSERT INTO categories (name, name_key) VALUES (?, ?) ON CONFLICT(name_key) DO NOTHING",
            (name, key),
        ).rowcount
    if not created:
        return render_template(
            "categories.html", name=name, error="Tên chuyên mục đã tồn tại."
        ), 400
    flash("Đã thêm chuyên mục.")
    return redirect(url_for("manage_categories"), 303)


@app.route("/hd/chuyen-muc/<int:category_id>/doi-ten", methods=["GET", "POST"])
def rename_category(category_id):
    require_admin()
    with connect() as con:
        category = con.execute(
            "SELECT id, name FROM categories WHERE id = ?", (str(category_id),)
        ).fetchone()
    if category is None:
        abort(404)
    if request.method == "GET":
        return render_template("category_rename.html", name=category["name"])

    name = " ".join(request.form.get("name", "").split())
    key = search_key(name)
    if not category_name_is_valid(name, key):
        return render_template(
            "category_rename.html", name=name, error="Nhập tên chuyên mục từ 1 đến 80 ký tự."
        ), 400
    with connect() as con:
        changed = con.execute(
            "UPDATE OR IGNORE categories SET name = ?, name_key = ? WHERE id = ?",
            (name, key, category["id"]),
        ).rowcount
    if not changed:
        return render_template(
            "category_rename.html", name=name, error="Tên chuyên mục đã tồn tại."
        ), 400
    flash("Đã đổi tên chuyên mục.")
    return redirect(url_for("manage_categories"), 303)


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
    category_filter = request.args.get("muc", "")
    category_title = ""
    conditions = [PUBLIC_DOCUMENT]
    parameters = []
    if category_filter == UNCATEGORIZED_FILTER:
        category_title = get_uncategorized_name()
        conditions.append("d.category_id IS NULL")
    elif category_filter:
        category = next(
            (item for item in get_categories() if str(item["id"]) == category_filter), None
        )
        if category is None:
            abort(404)
        category_title = category["name"]
        conditions.append("d.category_id = ?")
        parameters.append(category["id"])
    terms = search_key(query).split()
    conditions.extend("instr(d.search_text, ?) > 0" for _ in terms)
    parameters.extend(terms)
    with connect() as con:
        docs = con.execute(
            f"""SELECT d.slug, d.title, d.kind, d.created, d.updated_at, d.category_id,
                       c.name AS category_name
                FROM documents d LEFT JOIN categories c ON c.id = d.category_id
                WHERE {' AND '.join(conditions)} ORDER BY d.created DESC, d.rowid DESC""",
            parameters,
        ).fetchall()
    grouped_docs = defaultdict(list)
    for doc in docs:
        grouped_docs[doc["category_id"]].append(doc)
    groups = [
        (item["id"], item["name"], grouped_docs[item["id"]])
        for item in get_categories() if item["id"] in grouped_docs
    ]
    if None in grouped_docs:
        groups.append((None, get_uncategorized_name(), grouped_docs[None]))
    return render_template(
        "library.html", docs=docs, q=query, category_filter=category_filter,
        category_title=category_title, groups=groups,
    )


@app.route("/hd/tai-len", methods=["GET", "POST"])
def upload():
    require_admin()
    return upload_form()


@app.route("/hd/tai-lieu/<slug>/thay-tep", methods=["GET", "POST"])
def replace_document(slug):
    require_admin()
    doc = get_document(slug)
    if doc["archived_at"] or doc["status"] != "published":
        abort(404)
    return upload_form(doc)


def new_category_choice():
    choice = request.args.get("muc", "")
    if choice in {UNCATEGORIZED_FILTER, "none"}:
        return "none"
    if any(str(category["id"]) == choice for category in get_categories()):
        return choice
    return "auto"


def existing_category_choice(doc):
    return str(doc["category_id"]) if doc["category_id"] is not None else "none"


def require_current_revision(doc):
    revision = str(doc["revision"])
    if request.form.get("revision", revision) != revision:
        abort(409, "Bài đã thay đổi. Hãy tải lại trước khi lưu.")


def upload_form(doc=None):
    initial_title = doc["title"] if doc is not None else ""
    default_category = existing_category_choice(doc) if doc is not None else new_category_choice()
    if request.method == "GET":
        return render_template("upload.html", doc=doc, title=initial_title, category_choice=default_category)
    if request.headers.get("Sec-Fetch-Site") == "cross-site":
        abort(403)
    if doc is not None:
        require_current_revision(doc)
    file = request.files.get("file")
    title = request.form.get("title", "").strip()
    category_choice = request.form.get("category", default_category)
    if not file or not file.filename:
        return render_template(
            "upload.html", doc=doc, title=title, category_choice=category_choice,
            error="Chọn một file Word hoặc Excel.",
        ), 400
    source = Path(file.filename.replace(chr(92), "/"))
    title = title or initial_title or source.stem
    if not title or len(title) > 160:
        return render_template(
            "upload.html", doc=doc, title=title, category_choice=category_choice,
            error="Nhập tiêu đề tối đa 160 ký tự.",
        ), 400
    kind = source.suffix.lower()
    try:
        html, plain = convert(file.read(), kind)
        category_id = choose_category(category_choice, title, plain)
    except (ConversionError, InvalidCategory) as exc:
        return render_template(
            "upload.html", doc=doc, title=title, category_choice=category_choice, error=str(exc)
        ), 400
    slug = insert_document(title, kind[1:].upper(), html, plain, category_id, replacement=doc)
    return redirect(url_for("article", slug=slug), 303)


def insert_document(title, kind, html, plain, category_id, replacement=None):
    stem = re.sub(r"[^a-z0-9]+", "-", search_key(title)).strip("-")[:65] or "tai-lieu"
    slug = f"{stem}-{uuid4().hex[:12]}"
    replacement_for = replacement["slug"] if replacement is not None else None
    replacement_revision = replacement["revision"] if replacement is not None else None
    with connect() as con:
        con.execute(
            """INSERT INTO documents
                   (slug, title, kind, html, search_text, category_id, status,
                    replacement_for, replacement_revision)
               VALUES (?, ?, ?, ?, ?, ?, 'draft', ?, ?)""",
            (slug, title, kind, html, search_key(f"{title} {plain}"), category_id,
             replacement_for, replacement_revision),
        )
    return slug


@app.get("/hd/tai-lieu/<slug>")
def article(slug):
    doc = get_document(slug, public_only=not session.get("admin"))
    soup = BeautifulSoup(doc["html"], "html.parser")
    headings = []
    for i, heading in enumerate(soup.find_all(["h2", "h3", "h4", "h5", "h6"]), 1):
        heading["id"] = f"muc-{i}"
        headings.append((heading["id"], heading.get_text(" ", strip=True), heading.name))
    return render_template("article.html", doc=doc, headings=headings, content=Markup(str(soup)))


def get_document(slug, *, public_only=False):
    visibility = f"AND {PUBLIC_DOCUMENT}" if public_only else ""
    with connect() as con:
        doc = con.execute(
            f"""SELECT d.*, c.name AS category_name
                FROM documents d LEFT JOIN categories c ON c.id = d.category_id
                WHERE d.slug = ? {visibility}""",
            (slug,),
        ).fetchone()
    if doc is None:
        abort(404)
    return doc


def editable_document(slug):
    doc = get_document(slug)
    if doc["archived_at"]:
        abort(404)
    return doc


@app.route("/hd/tai-lieu/<slug>/sua", methods=["GET", "POST"])
def edit(slug):
    require_admin()
    doc = editable_document(slug)
    category_choice = existing_category_choice(doc)
    if request.method == "GET":
        return render_template(
            "editor.html", doc=doc, title=doc["title"], content=Markup(editor_content(doc["html"], doc["html"])),
            category_choice=category_choice,
        )
    require_current_revision(doc)
    return save_article(doc, category_choice)


@app.route("/hd/soan-bai", methods=["GET", "POST"])
def create():
    require_admin()
    category_choice = new_category_choice()
    if request.method == "GET":
        return render_template("editor.html", doc=None, title="", content="", category_choice=category_choice)
    return save_article(None, category_choice)


def save_article(doc, default_category):
    title = request.form.get("title", "").strip()
    category_choice = request.form.get("category", default_category)
    original_html = doc["html"] if doc is not None else None
    raw = request.form.get("html", "")
    if original_html is not None:
        try:
            raw = restore_editor_images(raw, original_html)
        except ConversionError as exc:
            return render_template(
                "editor.html", doc=doc, title=title, content=Markup(editor_content(original_html, original_html)),
                category_choice=category_choice, error=str(exc),
            ), 400
    html = clean_html(raw)
    soup = BeautifulSoup(html, "html.parser")
    plain = soup.get_text(" ", strip=True)
    if not title or len(title) > 160 or (not plain and not soup.find("img", src=True)):
        return render_template(
            "editor.html", doc=doc, title=title, content=Markup(editor_content(html, original_html)),
            category_choice=category_choice,
            error="Nhập tiêu đề tối đa 160 ký tự và nội dung bài viết.",
        ), 400
    try:
        category_id = choose_category(category_choice, title, plain)
    except InvalidCategory as exc:
        return render_template(
            "editor.html", doc=doc, title=title, content=Markup(editor_content(html, original_html)),
            category_choice=category_choice, error=str(exc),
        ), 400
    if doc is None:
        slug = insert_document(title, "HTML", html, plain, category_id)
    else:
        slug = doc["slug"]
        with connect() as con:
            changed = con.execute(
                """UPDATE documents
                   SET title = ?, html = ?, search_text = ?, category_id = ?,
                       updated_at = CURRENT_TIMESTAMP, revision = revision + 1
                   WHERE slug = ? AND archived_at IS NULL AND revision = ?""",
                (title, html, search_key(f"{title} {plain}"), category_id, slug, doc["revision"]),
            ).rowcount
        if not changed:
            abort(409, "Bài đã thay đổi. Hãy tải lại trước khi lưu.")
    return redirect(url_for("article", slug=slug), 303)


@app.route("/hd/tai-lieu/<slug>/thong-tin", methods=["GET", "POST"])
def edit_metadata(slug):
    require_admin()
    doc = editable_document(slug)
    category_choice = existing_category_choice(doc)
    if request.method == "GET":
        return render_template("metadata.html", doc=doc, title=doc["title"], category_choice=category_choice)

    require_current_revision(doc)
    title = request.form.get("title", "").strip()
    category_choice = request.form.get("category", category_choice)
    if not title or len(title) > 160:
        return render_template(
            "metadata.html", doc=doc, title=title, category_choice=category_choice,
            error="Nhập tiêu đề tối đa 160 ký tự.",
        ), 400
    plain = BeautifulSoup(doc["html"], "html.parser").get_text(" ", strip=True)
    try:
        category_id = choose_category(category_choice, title, plain)
    except InvalidCategory as exc:
        return render_template(
            "metadata.html", doc=doc, title=title, category_choice=category_choice, error=str(exc)
        ), 400
    with connect() as con:
        changed = con.execute(
            """UPDATE documents
               SET title = ?, search_text = ?, category_id = ?,
                   updated_at = CURRENT_TIMESTAMP, revision = revision + 1
               WHERE slug = ? AND archived_at IS NULL AND revision = ?""",
            (title, search_key(f"{title} {plain}"), category_id, slug, doc["revision"]),
        ).rowcount
    if not changed:
        abort(409, "Bài đã thay đổi. Hãy tải lại trước khi lưu.")
    flash("Đã cập nhật thông tin bài.")
    return redirect(url_for("article", slug=slug), 303)


@app.get("/hd/quan-ly-bai")
def manage_documents():
    require_admin()
    with connect() as con:
        documents = con.execute(
            """SELECT d.slug, d.title, d.kind, d.created, d.updated_at, d.category_id,
                      d.status, d.archived_at, d.revision, d.replacement_for, c.name AS category_name
               FROM documents d LEFT JOIN categories c ON c.id = d.category_id
               WHERE d.status = 'draft' OR d.archived_at IS NOT NULL
               ORDER BY COALESCE(d.archived_at, d.updated_at, d.created) DESC, d.rowid DESC"""
        ).fetchall()
    return render_template(
        "documents_admin.html",
        drafts=[doc for doc in documents if doc["archived_at"] is None],
        archived=[doc for doc in documents if doc["archived_at"] is not None],
    )


@app.post("/hd/tai-lieu/<slug>/xuat-ban")
def publish(slug):
    require_admin()
    with connect() as con:
        con.execute("BEGIN IMMEDIATE")
        doc = con.execute("SELECT * FROM documents WHERE slug = ?", (slug,)).fetchone()
        if doc is None:
            abort(404)
        require_current_revision(doc)
        if doc["status"] != "draft" or doc["archived_at"]:
            abort(409, "Chỉ có thể xuất bản bản nháp đang hoạt động.")
        target = doc["replacement_for"]
        if target is None:
            con.execute(
                """UPDATE documents SET status = 'published', updated_at = CURRENT_TIMESTAMP,
                       revision = revision + 1 WHERE slug = ?""",
                (slug,),
            )
            target = slug
        else:
            changed = con.execute(
                """UPDATE documents
                   SET title = ?, kind = ?, html = ?, search_text = ?, category_id = ?,
                       updated_at = CURRENT_TIMESTAMP, revision = revision + 1
                   WHERE slug = ? AND status = 'published' AND archived_at IS NULL AND revision = ?""",
                (doc["title"], doc["kind"], doc["html"], doc["search_text"],
                 doc["category_id"], target, doc["replacement_revision"]),
            ).rowcount
            if not changed:
                abort(409, "Bài gốc đã thay đổi. Hãy tải lại tệp thay thế từ bài gốc.")
            con.execute("DELETE FROM documents WHERE slug = ?", (slug,))
    flash("Đã xuất bản bài.")
    return redirect(url_for("article", slug=target), 303)


@app.post("/hd/tai-lieu/<slug>/xoa")
def delete(slug):
    require_admin()
    change_archive_state(slug, archived=True)
    flash("Đã chuyển bài vào thùng rác.")
    return redirect(url_for("manage_documents"), 303)


@app.post("/hd/tai-lieu/<slug>/khoi-phuc")
def restore(slug):
    require_admin()
    change_archive_state(slug, archived=False)
    flash("Đã khôi phục bài.")
    return redirect(url_for("manage_documents"), 303)


def change_archive_state(slug, archived):
    with connect() as con:
        doc = con.execute(
            "SELECT archived_at, revision FROM documents WHERE slug = ?", (slug,)
        ).fetchone()
        if doc is None:
            abort(404)
        require_current_revision(doc)
        if bool(doc["archived_at"]) == archived:
            return
        changed = con.execute(
            """UPDATE documents SET archived_at = CASE WHEN ? THEN CURRENT_TIMESTAMP ELSE NULL END,
                   revision = revision + 1 WHERE slug = ? AND revision = ?""",
            (archived, slug, doc["revision"]),
        ).rowcount
        if not changed:
            abort(409, "Bài đã thay đổi. Hãy tải lại trước khi tiếp tục.")


@app.errorhandler(413)
def too_large(_):
    return render_template(
        "base.html", page_title="Nội dung vượt giới hạn 12 MB",
    ), 413


@app.errorhandler(404)
def missing(_):
    return render_template("base.html", page_title="Không tìm thấy tài liệu"), 404


@app.errorhandler(403)
def forbidden(_):
    return render_template("base.html", page_title="Bạn cần đăng nhập quản trị"), 403


@app.errorhandler(409)
def conflict(error):
    return render_template("base.html", page_title=error.description), 409


if __name__ == "__main__":
    from waitress import serve

    port = int(os.environ.get("HD_PORT", "8080"))
    print(f"Serving http://{host}:{port}/hd/", flush=True)
    serve(app, host=host, port=port, max_request_body_size=13 * 1024 * 1024)
