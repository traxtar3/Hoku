"""The trip book: a trip's agenda as printable lines, and as a Word (.docx) file."""

from datetime import date, datetime
from io import BytesIO
from xml.sax.saxutils import escape
from zipfile import ZipFile, ZIP_DEFLATED
from zoneinfo import ZoneInfo
import re

W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'


def safe_text(value):
    return escape(
        re.sub(
            r"[\x00-\x08\x0b\x0c\x0e-\x1f\ud800-\udfff\ufffe\uffff]",
            "",
            str(value or ""),
        )
    )


# ---- Agenda lines -----------------------------------------------------------
# The browser preview and the Word file are both built from these lines, so they
# always say the same thing.

SHORT_AIRLINE = re.compile(
    r"(Delta|United|American|Alaska|Hawaiian|Southwest|Frontier|Spirit)\b.*", re.I
)

# Fare class, meal and aircraft, as airline receipts word them. The book leaves
# these out; anything else in a flight's notes is printed.
BOOKING_DETAIL = re.compile(
    r"\s*((Coach|Economy|Business|First|Premium\b.*) Class\b|(No )?Meal Service\b"
    r"|Food for Purchase\b|(Boeing|Airbus|Embraer|Bombardier|Canadair)\b)",
    re.I,
)


def day_label(value):
    return f"{date.fromisoformat(value):%A, %d %B %Y}"


def _time(value):
    return value.replace(":", "")


def _join(parts, separator):
    return separator.join(p for p in parts if p)


def _gate(terminal, gate):
    terminal, gate = (terminal or "").strip(), (gate or "").strip()
    if terminal and "terminal" not in terminal.lower():
        # "Terminal 2", but "South Terminal".
        terminal = (
            f"Terminal {terminal}" if len(terminal) <= 2 else f"{terminal} Terminal"
        )
    return _join([terminal, gate and f"Gate {gate}"], ", ")


def _place(city, airport):
    city = (city or "").split(",")[0]
    return f"{city} ({airport})" if city and airport else city or airport or ""


def _notes(text):
    return [line.strip() for line in (text or "").splitlines() if line.strip()]


def _gap(first, second):
    """Minutes from one UTC timestamp to another, or None."""
    if not first or not second:
        return None
    return round(
        (datetime.fromisoformat(second) - datetime.fromisoformat(first)).total_seconds()
        / 60
    )


def _item(time, text, confirmation="", details=()):
    return {
        "type": "item",
        "time": time,
        "text": text,
        "confirmation": confirmation or "",
        "details": list(details),
    }


def _aside(text, tone):
    return {"type": "aside", "text": text, "tone": tone}


def _flight(e, following):
    """The departure lines and the arrival lines of a flight."""
    airline = re.sub(r",? (Inc|LLC|Ltd)\.?$", "", (e["carrier"] or "").strip())
    airline = SHORT_AIRLINE.sub(r"\1", airline)
    # An airline code has a letter in it, so a bare 7985 keeps all its digits.
    number = (e["flight_number"] or "").strip()
    number = re.sub(r"^(?=\d?[A-Z])[A-Z0-9]{2} ?(?=\d+$)", "", number)
    flight = _join([airline, "Flight", number], " ")
    origin = _place(e["origin_city"], e["departure_airport"])
    target = _place(e["destination_city"], e["arrival_airport"])
    notes = e["notes"] or ""
    seat = re.search(r"\bSeats?:? (\d{1,3}[A-Z])\b,? ?", notes)
    if seat:
        notes = notes[: seat.start()] + notes[seat.end() :]
    notes = "\n".join(
        ", ".join(
            p for p in re.split(r",\s*", line) if p and not BOOKING_DETAIL.match(p)
        )
        for line in notes.splitlines()
    )
    text = f"Depart {origin} on {flight}" if origin and number else e["title"]
    text = _join(
        [
            text,
            _gate(e["departure_terminal"], e["departure_gate"]),
            seat and f"Seat {seat[1]}",
        ],
        "; ",
    )
    leave = [_item(_time(e["start"]), text, e["confirmation_number"], _notes(notes))]
    landing = _join(
        [
            f"Arrive {target}" if target else f"Arrive ({e['title']})",
            _gate(e["arrival_terminal"], e["arrival_gate"]),
        ],
        "; ",
    )
    arrive = [_item(_time(e["end"]), landing)]
    if (e["end_day"], e["end"]) < (e["day"], e["start"]):
        # Crossed the date line: the local arrival is "before" the departure, so
        # keep the two together instead of listing the arrival on an earlier day.
        arrive[0]["text"] += f" on {day_label(e['end_day'])}"
        leave += arrive
        arrive = []
    elif e["end_day"] > e["day"]:
        landed = e["end_day"]
        if e["end_utc"] and e["start_zone"]:
            # The date at the departure city when the flight lands.
            landed = (
                datetime.fromisoformat(e["end_utc"])
                .astimezone(ZoneInfo(e["start_zone"]))
                .date()
                .isoformat()
            )
        overnight = landed > e["day"]
        leave.append(
            _aside(
                (
                    "--Overnight Flight--"
                    if overnight
                    else f"--Arrives {day_label(e['end_day'])}--"
                ),
                "blue",
            )
        )
    if following and e["arrival_airport"] == following["departure_airport"] != "":
        wait = _gap(e["end_utc"], following["start_utc"])
        if wait is not None and 0 < wait <= 12 * 60:
            hours, minutes = divmod(wait, 60)
            text = _join(
                [hours and f"{hours} hour", minutes and f"{minutes} minute"], " "
            )
            (arrive or leave).append(_aside(f"{text} connection.", "red"))
    return leave, arrive


def _line(e):
    """Any agenda item other than a flight."""
    title, place = e["title"], (e["location"] or "").strip()
    role = e["reservation_role"]
    if role:
        hotel = re.sub(r" — check-(in|out)$", "", title)
        if role == "checkout":
            return _item(_time(e["start"]), f"Check out of {hotel}")
        return _item(
            _time(e["start"]),
            _join([f"Check in to {hotel}", place], ", "),
            e["confirmation_number"],
            _notes(e["notes"]),
        )
    if place and place.lower() not in title.lower():
        title += f", {place}"
    time = _time(e["start"])
    if e["kind"] not in {"Note", "Transit", "Transportation"}:
        time += f"-{_time(e['end'])}"
        if e["end_day"] != e["day"]:
            title += f" (until {day_label(e['end_day'])})"
    return _item(time, title, e["confirmation_number"], _notes(e["notes"]))


def agenda_days(events):
    """The trip book: [{"label": day, "lines": [item or aside, ...]}, ...].

    Cancelled items are left out, and a flight's arrival is listed on the day it
    lands. Each day is in the order things happen, which isn't the order of the
    local clocks after crossing the date line. A day with an item that has no
    time zone goes by the local clocks.
    """
    events = [
        {**e, "end_day": e["end_day"] or e["day"]}
        for e in events
        if e["status"] != "Cancelled"
    ]
    flights = sorted(
        (e for e in events if e["kind"] == "Flight"),
        key=lambda e: e["start_utc"] or f"{e['day']}T{e['start']}",
    )
    following = {a["id"]: b for a, b in zip(flights, flights[1:])}
    groups = []
    for e in events:
        if e["kind"] == "Flight":
            leave, arrive = _flight(e, following.get(e["id"]))
            groups.append((e["day"], e["start"], e["start_utc"], leave))
            if arrive:
                groups.append((e["end_day"], e["end"], e["end_utc"], arrive))
        else:
            groups.append((e["day"], e["start"], e["start_utc"], [_line(e)]))
    unplaced = {day for day, _, utc, _ in groups if not utc}
    days = {}
    for day, _, _, lines in sorted(
        groups, key=lambda g: (g[0], g[1] if g[0] in unplaced else g[2])
    ):
        days.setdefault(day, []).extend(lines)
    return [{"label": day_label(day), "lines": days[day]} for day in days]


# ---- Word -------------------------------------------------------------------
# Measurements (twentieths of a point) follow the group's own trip book.

BULLET, TEXT, DETAIL = 360, 720, 1440
COLORS = {"red": "FF0000", "blue": "006FC0"}


def run(text, *, bold=False, color=None, font=None, size=None, fill=None):
    props = (
        (f'<w:rFonts w:ascii="{font}" w:hAnsi="{font}" w:cs="{font}"/>' if font else "")
        + ("<w:b/>" if bold else "")
        + (f'<w:color w:val="{color}"/>' if color else "")
        + (f'<w:sz w:val="{size}"/>' if size else "")
        + (f'<w:shd w:val="clear" w:color="auto" w:fill="{fill}"/>' if fill else "")
    )
    return f'<w:r><w:rPr>{props}</w:rPr><w:t xml:space="preserve">{safe_text(text)}</w:t></w:r>'


def paragraph(runs, props=""):
    return f"<w:p><w:pPr>{props}</w:pPr>{runs}</w:p>"


def bullet(level):
    return f'<w:numPr><w:ilvl w:val="{level}"/><w:numId w:val="1"/></w:numPr>'


def word_line(line):
    if line["type"] == "aside":
        return [
            paragraph(
                run(
                    line["text"],
                    bold=line["tone"] == "blue",
                    color=COLORS[line["tone"]],
                ),
                '<w:jc w:val="center"/>',
            )
        ]
    # Wrapped lines start after the time, as in the group's trip book.
    indent = TEXT + (1300 if "-" in line["time"] else 690)
    text = (
        run(line["time"] + ":", bold=True)
        + run(" " + line["text"])
        + (
            run(f" (Conf # {line['confirmation']})", bold=True, color="C00000")
            if line["confirmation"]
            else ""
        )
    )
    return [
        paragraph(
            text,
            ("<w:keepNext/>" if line["details"] else "")
            + "<w:keepLines/>"
            + bullet(0)
            + f'<w:tabs><w:tab w:val="left" w:pos="{TEXT}"/></w:tabs>'
            + f'<w:ind w:left="{indent}" w:hanging="{indent - BULLET}"/>',
        )
    ] + [paragraph(run(d), "<w:keepLines/>" + bullet(1)) for d in line["details"]]


def word_book(book):
    """The agenda as a Word file. `book` has "title" and "days" (agenda_days)."""
    body = []
    for number, day in enumerate(book["days"]):
        body.append(
            paragraph(
                # Shading the text too keeps it readable in viewers that skip
                # paragraph shading.
                run(day["label"], bold=True, color="FFFFFF", fill="000000"),
                '<w:keepNext/><w:shd w:val="clear" w:color="auto" w:fill="000000"/>'
                f'<w:spacing w:before="{300 if number else 0}" w:after="240"/>',
            )
        )
        for line in day["lines"]:
            body.extend(word_line(line))
    if not body:
        body.append(paragraph(run("No agenda items.")))
    edges = "".join(
        f'<w:{side} w:val="{kind}" w:sz="24" w:space="24" w:color="000000"/>'
        for side, kind in (
            ("top", "thinThickSmallGap"),
            ("left", "thinThickSmallGap"),
            ("bottom", "thickThinSmallGap"),
            ("right", "thickThinSmallGap"),
        )
    )
    section = (
        '<w:sectPr><w:headerReference w:type="default" r:id="rId2"/><w:footerReference w:type="default" r:id="rId3"/>'
        '<w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1400" w:right="1190" w:bottom="1300" w:left="1260" w:header="720" w:footer="860" w:gutter="0"/>'
        f'<w:pgBorders w:offsetFrom="page">{edges}</w:pgBorders></w:sectPr>'
    )
    document = f'{XML}<w:document xmlns:w="{W}" xmlns:r="{R}"><w:body>{"".join(body)}{section}</w:body></w:document>'
    styles = (
        f'{XML}<w:styles xmlns:w="{W}"><w:style w:type="paragraph" w:styleId="Normal" w:default="1"><w:name w:val="Normal"/>'
        '<w:pPr><w:spacing w:before="0" w:after="0" w:line="293" w:lineRule="exact"/></w:pPr>'
        '<w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial" w:cs="Arial"/><w:sz w:val="24"/></w:rPr></w:style></w:styles>'
    )
    levels = "".join(
        f'<w:lvl w:ilvl="{level}"><w:start w:val="1"/><w:numFmt w:val="bullet"/><w:lvlText w:val="•"/><w:lvlJc w:val="left"/>'
        f'<w:pPr><w:ind w:left="{left}" w:hanging="360"/></w:pPr><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial" w:cs="Arial"/><w:b w:val="0"/></w:rPr></w:lvl>'
        for level, left in ((0, TEXT), (1, DETAIL))
    )
    numbering = (
        f'{XML}<w:numbering xmlns:w="{W}"><w:abstractNum w:abstractNumId="0"><w:multiLevelType w:val="hybridMultilevel"/>{levels}</w:abstractNum>'
        '<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num></w:numbering>'
    )
    header = paragraph(
        run(book["title"], bold=True, font="Times New Roman"), '<w:jc w:val="center"/>'
    )
    courier = {"font": "Courier New", "size": 20}
    footer = paragraph(
        run("Page | ", **courier)
        + '<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> PAGE </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r>'
        + run("1", **courier)
        + '<w:r><w:fldChar w:fldCharType="end"/></w:r>',
        '<w:jc w:val="right"/>',
    )
    types = (
        f'{XML}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>'
        + "".join(
            f'<Override PartName="/word/{part}.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.{kind}+xml"/>'
            for part, kind in [
                ("document", "document.main"),
                ("styles", "styles"),
                ("numbering", "numbering"),
                ("header1", "header"),
                ("footer1", "footer"),
            ]
        )
        + "</Types>"
    )
    rels = f'{XML}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="{R}/officeDocument" Target="word/document.xml"/></Relationships>'
    word_rels = (
        f'{XML}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        + "".join(
            f'<Relationship Id="rId{i}" Type="{R}/{kind}" Target="{file}.xml"/>'
            for i, kind, file in [
                (1, "styles", "styles"),
                (2, "header", "header1"),
                (3, "footer", "footer1"),
                (4, "numbering", "numbering"),
            ]
        )
        + "</Relationships>"
    )
    result = BytesIO()
    with ZipFile(result, "w", ZIP_DEFLATED) as z:
        for path, content in {
            "[Content_Types].xml": types,
            "_rels/.rels": rels,
            "word/document.xml": document,
            "word/styles.xml": styles,
            "word/numbering.xml": numbering,
            "word/_rels/document.xml.rels": word_rels,
            "word/header1.xml": f'{XML}<w:hdr xmlns:w="{W}">{header}</w:hdr>',
            "word/footer1.xml": f'{XML}<w:ftr xmlns:w="{W}">{footer}</w:ftr>',
        }.items():
            z.writestr(path, content)
    return result.getvalue()
