import base64
from html import escape
from io import BytesIO
from zipfile import ZipFile

import bleach
import mammoth
import xlrd
from bs4 import BeautifulSoup
from openpyxl import load_workbook


class ConversionError(ValueError):
    pass


IMAGE_TYPES = {"image/png", "image/jpeg", "image/gif", "image/webp"}
MAX_CELLS = 100_000


@mammoth.images.img_element
def inline_image(image):
    if image.content_type not in IMAGE_TYPES:
        return {"alt": "Ảnh không được hỗ trợ"}
    with image.open() as stream:
        encoded = base64.b64encode(stream.read()).decode("ascii")
    return {"src": f"data:{image.content_type};base64,{encoded}"}


def allowed_attribute(tag, name, value):
    if tag == "img":
        return name == "alt" or (
            name == "src" and any(value.startswith(f"data:{mime};base64,") for mime in IMAGE_TYPES)
        )
    return name in {
        "a": {"href", "title", "id"},
        "td": {"colspan", "rowspan"},
        "th": {"colspan", "rowspan", "scope"},
    }.get(tag, set()) and (name != "href" or not value.strip().lower().startswith("data:"))


def word_html(buffer):
    style_map = "\n".join(
        f"p.Heading{level} => h{min(level + 1, 6)}:fresh" for level in range(1, 10)
    )
    result = mammoth.convert_to_html(buffer, style_map=style_map, convert_image=inline_image)
    return clean_html(result.value)


def clean_html(html):
    return bleach.clean(
        html,
        tags={"p", "h2", "h3", "h4", "h5", "h6", "a", "strong", "em", "u", "s",
              "ul", "ol", "li", "table", "thead", "tbody", "tr", "th", "td", "img",
              "blockquote", "br", "sup", "sub", "div", "b", "i"},
        attributes=allowed_attribute,
        protocols={"http", "https", "mailto", "data"},
        strip=True,
    )


def editor_sources(html):
    soup = BeautifulSoup(html, "html.parser")
    return {
        str(index): image["src"]
        for index, image in enumerate(soup.find_all("img", src=True))
        if image["src"].startswith("data:image/")
    }


def editor_content(html, original_html):
    if not original_html or "<img" not in html or "<img" not in original_html:
        return html
    source_ids = {src: image_id for image_id, src in editor_sources(original_html).items()}
    soup = BeautifulSoup(html, "html.parser")
    for image in soup.find_all("img", src=True):
        image_id = source_ids.get(image["src"])
        if image_id is not None:
            image["data-source-image"] = image_id
    return str(soup)


def restore_editor_images(html, original_html):
    if "data-source-image" not in html:
        return html
    sources = editor_sources(original_html)
    soup = BeautifulSoup(html, "html.parser")
    for image in soup.find_all("img", attrs={"data-source-image": True}):
        image_id = image.attrs.pop("data-source-image")
        if not image.get("src"):
            if image_id not in sources:
                raise ConversionError("Ảnh tham chiếu đã thay đổi. Mở lại bài để sửa.")
            image["src"] = sources[image_id]
    return str(soup)


def excel_html(sheets):
    output = []
    remaining = MAX_CELLS
    for name, rows in sheets:
        body = []
        for row in rows:
            remaining -= len(row)
            if remaining < 0:
                raise ConversionError("Bảng vượt 100.000 ô. Hãy chia thành nhiều file.")
            if not any(value is not None and value != "" for value in row):
                continue
            tag = "td" if body else "th"
            scope = ' scope="col"' if tag == "th" else ""
            cells = "".join(
                f"<{tag}{scope}>{escape(str(value)) if value is not None else ''}</{tag}>"
                for value in row
            )
            body.append(f"<tr>{cells}</tr>")
        output.append(f"<h2>{escape(name)}</h2>")
        if body:
            output.append(
                f"<table><thead>{body[0]}</thead><tbody>{''.join(body[1:])}</tbody></table>"
            )
        else:
            output.append("<p>Sheet trống.</p>")
    return "".join(output)


def convert(raw, kind):
    if kind not in {".docx", ".xlsx", ".xls"}:
        raise ConversionError("Hỗ trợ .docx, .xlsx và .xls. Với Word .doc, hãy lưu lại thành .docx.")
    try:
        buffer = BytesIO(raw)
        if kind in {".docx", ".xlsx"}:
            with ZipFile(buffer) as archive:
                if sum(item.file_size for item in archive.infolist()) > 60 * 1024 * 1024:
                    raise ConversionError("Nội dung sau giải nén vượt giới hạn 60 MB.")
            buffer.seek(0)
        if kind == ".docx":
            html = word_html(buffer)
        elif kind == ".xlsx":
            workbook = load_workbook(buffer, read_only=True, data_only=True, keep_links=False)
            try:
                html = excel_html(
                    (sheet.title, sheet.values) for sheet in workbook.worksheets
                    if sheet.sheet_state == "visible"
                )
            finally:
                workbook.close()
        else:
            workbook = xlrd.open_workbook(file_contents=raw)
            html = excel_html(
                (sheet.name, (sheet.row_values(i) for i in range(sheet.nrows)))
                for sheet in workbook.sheets() if sheet.visibility == 0
            )
    except ConversionError:
        raise
    except Exception as exc:
        raise ConversionError("Không đọc được file. Kiểm tra định dạng hoặc lưu lại từ Word/Excel.") from exc
    soup = BeautifulSoup(html, "html.parser")
    plain = soup.get_text(" ", strip=True)
    if not plain and not soup.find("img", src=True):
        raise ConversionError("File không có nội dung để hiển thị.")
    return html, plain
