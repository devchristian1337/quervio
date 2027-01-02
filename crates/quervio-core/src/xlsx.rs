//! A styled Excel worksheet. Use native cells only for SQL values that fit
//! Excel's precision. Strings, including formula-like input, stay literal.
//!
//! The sheet is rendered and compressed on every core, a piece at a time.
//! Deflate lets independently compressed pieces follow one another in one
//! stream, so the pieces are simply written in order; the ZIP container
//! around them is written here because ZIP libraries compress each file in
//! it on one thread.

use std::io::{self, Seek, SeekFrom, Write};

use flate2::{Compress, Compression, Crc, FlushCompress};
use rayon::prelude::*;

use crate::results::{ColumnKind, ResultColumn, ResultSet};
use std::fmt::Write as _;

mod values;
const STYLES: &str = include_str!("xlsx/styles.xml");

/// Rows a worksheet holds, the header included.
const MAX_ROWS: usize = 1_048_576;
/// UTF-16 code units an Excel cell holds.
const MAX_CELL_UNITS: usize = 32_767;
/// About how much XML goes around the text of one cell.
const CELL_MARKUP: usize = 72;

const CONTENT_TYPES: &str = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>"#;
const PACKAGE_RELATIONSHIPS: &str = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>"#;
const WORKBOOK: &str = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Data" sheetId="1" r:id="rId1"/></sheets></workbook>"#;
const WORKBOOK_RELATIONSHIPS: &str = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>"#;
const SHEET_START: &str = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/><selection pane="bottomLeft" activeCell="A2" sqref="A2"/></sheetView></sheetViews>"#;

impl ResultSet {
    /// Writes the whole set, in the order shown, as an `.xlsx` workbook to
    /// `out`, which must be empty. Data Excel cannot hold is refused before
    /// anything is written. NULL is an empty cell, an empty string a text
    /// cell without text.
    pub fn write_xlsx(&self, out: &mut (impl Write + Seek)) -> io::Result<()> {
        self.write_workbook(out, u64::from(u32::MAX))
    }

    /// `zip_limit` is where the container switches to ZIP64 fields.
    fn write_workbook(&self, out: &mut (impl Write + Seek), zip_limit: u64) -> io::Result<()> {
        self.refuse_clipped()?;
        if self.row_count() >= MAX_ROWS {
            return Err(refused(
                "Excel worksheet row limit reached. Export CSV instead.".into(),
            ));
        }
        let letters: Vec<String> = (0..self.columns().len()).map(column_letters).collect();
        let widths = self.column_widths().map_err(|(row, column)| {
            refused(format!(
                "Row {row}, column {}: Excel cells hold at most 32,767 characters. Export CSV instead.",
                letters[column]
            ))
        })?;

        let mut zip = Zip {
            out,
            limit: zip_limit,
            at: 0,
            entries: Vec::new(),
        };
        for (name, xml) in [
            ("[Content_Types].xml", CONTENT_TYPES),
            ("_rels/.rels", PACKAGE_RELATIONSHIPS),
            ("xl/workbook.xml", WORKBOOK),
            ("xl/styles.xml", STYLES),
            ("xl/_rels/workbook.xml.rels", WORKBOOK_RELATIONSHIPS),
        ] {
            zip.start(name)?;
            zip.write(&Piece::deflate(xml)?)?;
            zip.end()?;
        }

        zip.start("xl/worksheets/sheet1.xml")?;
        let mut header = String::from(SHEET_START);
        if !widths.is_empty() {
            header.push_str("<cols>");
            for (index, width) in widths.iter().enumerate() {
                let col = index + 1;
                write!(
                    header,
                    r#"<col min="{col}" max="{col}" width="{width}" customWidth="1"/>"#
                )
                .expect("writing to a String cannot fail");
            }
            header.push_str("</cols>");
        }
        header.push_str("<sheetData>");
        let names = self
            .columns()
            .iter()
            .map(|column| Some(column.name.as_str()));
        push_row(&mut header, 1, &letters, self.columns(), names);
        zip.write(&Piece::deflate(&header)?)?;
        self.render_pieces(
            std::slice::from_ref(&(0..self.row_count())),
            letters.len() * CELL_MARKUP,
            |row, stored, xml| {
                let cells = (0..letters.len()).map(|column| stored.text(column));
                push_row(xml, row + 2, &letters, self.columns(), cells);
            },
            |xml| Piece::deflate(&xml),
            |piece| zip.write(&piece?),
        )?;
        let mut end = String::from("</sheetData>");
        if let Some(last) = letters.last() {
            write!(
                end,
                r#"<autoFilter ref="A1:{last}{}"/>"#,
                self.row_count() + 1
            )
            .expect("writing to a String cannot fail");
        }
        end.push_str("</worksheet>");
        zip.write(&Piece::deflate(&end)?)?;
        zip.end()?;
        zip.finish()
    }

    /// Measure during the existing validation pass. Each worker keeps only
    /// column maxima and the first oversized cell in display order.
    fn column_widths(&self) -> Result<Vec<usize>, (usize, usize)> {
        let mut widths = Vec::with_capacity(self.columns().len());
        for (i, col) in self.columns().iter().enumerate() {
            let width = measure(&col.name, 5).ok_or((0, i))?;
            widths.push(width);
        }
        type Widths = Result<Vec<usize>, (usize, usize)>;
        let combine = |mut a: Widths, b: Widths| match (&mut a, b) {
            (Ok(left), Ok(right)) => {
                for (l, r) in left.iter_mut().zip(right) {
                    *l = (*l).max(r);
                }
                a
            }
            (Err(x), Err(y)) => Err((*x).min(y)),
            (_, Err(y)) => Err(y),
            (Err(_), _) => a,
        };
        let initial = || Ok(widths.clone());
        (0..self.row_count())
            .into_par_iter()
            .with_min_len(1024)
            .fold(initial, |state, row| {
                let mut local = state?;
                let stored = self.shown_row(row);
                for (column, width) in local.iter_mut().enumerate() {
                    if let Some(text) = stored.text(column) {
                        *width = (*width).max(measure(text, 3).ok_or((row + 1, column))?);
                    }
                }
                Ok(local)
            })
            .reduce(initial, combine)
    }
}

fn refused(message: String) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message)
}

/// `A`, `B`, … `Z`, `AA`: the name of a column counted from zero.
fn column_letters(column: usize) -> String {
    let mut letters = Vec::new();
    let mut left = column + 1;
    while left > 0 {
        left -= 1;
        letters.push(char::from(b'A' + (left % 26) as u8));
        left /= 26;
    }
    letters.iter().rev().collect()
}

fn measure(text: &str, padding: usize) -> Option<usize> {
    if text.len() > MAX_CELL_UNITS && text.encode_utf16().count() > MAX_CELL_UNITS {
        return None;
    }
    let mut width = 0;
    for c in text.chars() {
        width += match c {
            'W' | 'M' | '@' | '\t' | '\u{2e80}'.. => 2,
            _ => 1,
        };
        if width >= 60 {
            break;
        }
    }
    Some((width + padding).clamp(12, 60))
}

fn push_row<'a>(
    xml: &mut String,
    number: usize,
    letters: &[String],
    columns: &[ResultColumn],
    cells: impl Iterator<Item = Option<&'a str>>,
) {
    let header = number == 1;
    let stripe = number % 2;
    let number = number.to_string();
    xml.push_str("<row>");
    for ((letters, col), text) in letters.iter().zip(columns).zip(cells) {
        xml.push_str("<c r=\"");
        xml.push_str(letters);
        xml.push_str(&number);
        let kind = if header { ColumnKind::Text } else { col.kind };
        let style = match (kind, text) {
            (ColumnKind::Number, Some(value)) => {
                if let Some(scale) = values::number_scale(value) {
                    write!(
                        xml,
                        r#"" s="{}"><v>{value}</v></c>"#,
                        18 + 2 * scale + stripe
                    )
                    .expect("writing to a String cannot fail");
                    continue;
                }
                4 + stripe
            }
            (ColumnKind::Date, Some(value)) => {
                if let Some((style, serial)) = values::temporal(value) {
                    write!(xml, r#"" s="{}"><v>{serial}</v></c>"#, style + stripe)
                        .expect("writing to a String cannot fail");
                    continue;
                }
                6 + stripe
            }
            _ if header => 1,
            _ => 2 + stripe,
        };
        write!(xml, r#"" s="{style}""#).expect("writing to a String cannot fail");
        match text {
            None => xml.push_str("/>"),
            Some(text) => {
                xml.push_str(r#" t="inlineStr"><is><t xml:space="preserve">"#);
                push_text(xml, text);
                xml.push_str("</t></is></c>");
            }
        }
    }
    xml.push_str("</row>");
}

/// Excel stores carriage returns and characters XML cannot hold as `_xHHHH_`;
/// a literal `_xHHHH_` in the text is escaped so reading does not decode it.
fn push_text(xml: &mut String, text: &str) {
    use std::fmt::Write;
    let mut copied = 0;
    for (at, byte) in text.bytes().enumerate() {
        let (escaped, length) = match byte {
            b'&' => ("&amp;", 1),
            b'<' => ("&lt;", 1),
            b'>' => ("&gt;", 1),
            b'_' if is_escape(&text.as_bytes()[at..]) => ("_x005F_", 1),
            b'\t' | b'\n' => continue,
            0..0x20 => ("", 1),
            // The first byte of both characters, never one inside another.
            0xef if text[at..].starts_with('\u{fffe}') => ("_xFFFE_", 3),
            0xef if text[at..].starts_with('\u{ffff}') => ("_xFFFF_", 3),
            _ => continue,
        };
        xml.push_str(&text[copied..at]);
        if escaped.is_empty() {
            let _ = write!(xml, "_x{byte:04X}_");
        } else {
            xml.push_str(escaped);
        }
        copied = at + length;
    }
    xml.push_str(&text[copied..]);
}

/// Whether `text` starts with what Excel would read as an escape.
fn is_escape(text: &[u8]) -> bool {
    text.len() > 6
        && text.starts_with(b"_x")
        && text[6] == b'_'
        && text[2..6].iter().all(u8::is_ascii_hexdigit)
}

/// Compressed text that can follow any other piece in one Deflate stream.
struct Piece {
    deflated: Vec<u8>,
    crc: Crc,
    size: u64,
}

impl Piece {
    fn deflate(text: &str) -> io::Result<Self> {
        let bytes = text.as_bytes();
        let mut crc = Crc::new();
        crc.update(bytes);
        // Room for the worst case, so one call does it all. Continuing a
        // flush that ran out of room differs between flate2's compressors:
        // miniz_oxide and zlib-rs (the app's, through velopack) each end it
        // early where the other does not.
        let mut deflated = Vec::with_capacity(bytes.len() + bytes.len() / 4 + 1024);
        let mut compress = Compress::new(Compression::default(), false);
        compress.compress_vec(bytes, &mut deflated, FlushCompress::Sync)?;
        // A sync flush ends on a whole byte with an empty block, without
        // marking the end of the stream.
        if compress.total_in() != bytes.len() as u64 || !deflated.ends_with(&[0, 0, 0xff, 0xff]) {
            return Err(io::Error::other("The workbook could not be compressed."));
        }
        deflated.shrink_to_fit();
        Ok(Self {
            deflated,
            crc,
            size: bytes.len() as u64,
        })
    }
}

/// An empty final block: the end of a Deflate stream.
const STREAM_END: [u8; 2] = [3, 0];

struct Entry {
    name: &'static str,
    /// Where its local header starts.
    at: u64,
    crc: Crc,
    deflated: u64,
    size: u64,
}

/// A ZIP file written front to back; only the sizes in an entry's header are
/// filled in afterwards. ZIP64 fields appear only where a value needs them,
/// because Excel offers to repair a small workbook that has them.
struct Zip<'a, W> {
    out: &'a mut W,
    /// Values from here on do not fit a 32-bit field.
    limit: u64,
    at: u64,
    entries: Vec<Entry>,
}

impl<W: Write + Seek> Zip<'_, W> {
    fn put(&mut self, bytes: &[u8]) -> io::Result<()> {
        self.at += bytes.len() as u64;
        self.out.write_all(bytes)
    }

    fn patch(&mut self, at: u64, bytes: &[u8]) -> io::Result<()> {
        self.out.seek(SeekFrom::Start(at))?;
        self.out.write_all(bytes)?;
        self.out.seek(SeekFrom::Start(self.at)).map(|_| ())
    }

    fn start(&mut self, name: &'static str) -> io::Result<()> {
        self.entries.push(Entry {
            name,
            at: self.at,
            crc: Crc::new(),
            deflated: 0,
            size: 0,
        });
        let mut header = Vec::new();
        header.extend(0x0403_4b50u32.to_le_bytes());
        header.extend(entry_kind(false));
        // CRC and sizes, known at the end.
        header.extend([0; 12]);
        header.extend((name.len() as u16).to_le_bytes());
        header.extend(0u16.to_le_bytes());
        header.extend(name.as_bytes());
        self.put(&header)
    }

    fn entry(&mut self) -> &mut Entry {
        self.entries.last_mut().expect("an entry was started")
    }

    fn write(&mut self, piece: &Piece) -> io::Result<()> {
        let entry = self.entry();
        entry.crc.combine(&piece.crc);
        entry.deflated += piece.deflated.len() as u64;
        entry.size += piece.size;
        self.put(&piece.deflated)
    }

    fn end(&mut self) -> io::Result<()> {
        self.put(&STREAM_END)?;
        self.entry().deflated += STREAM_END.len() as u64;
        let limit = self.limit;
        let entry = self.entry();
        let (at, crc, deflated, size) = (entry.at, entry.crc.sum(), entry.deflated, entry.size);
        if entry.needs_zip64(limit) {
            // The header has no room for them: they follow the data instead.
            self.patch(at + 4, &entry_kind(true))?;
            let mut descriptor = Vec::new();
            descriptor.extend(0x0807_4b50u32.to_le_bytes());
            descriptor.extend(crc.to_le_bytes());
            descriptor.extend(deflated.to_le_bytes());
            descriptor.extend(size.to_le_bytes());
            return self.put(&descriptor);
        }
        let mut sizes = Vec::new();
        for value in [crc, deflated as u32, size as u32] {
            sizes.extend(value.to_le_bytes());
        }
        self.patch(at + 14, &sizes)
    }

    /// Writes the directory of the entries, which ends the file.
    fn finish(mut self) -> io::Result<()> {
        let start = self.at;
        let count = self.entries.len() as u16;
        let mut directory = Vec::new();
        for entry in &self.entries {
            let zip64 = entry.needs_zip64(self.limit);
            let field = |value: u64| if zip64 { u32::MAX } else { value as u32 };
            directory.extend(0x0201_4b50u32.to_le_bytes());
            directory.extend(if zip64 { 45u16 } else { 20 }.to_le_bytes());
            directory.extend(entry_kind(zip64));
            for value in [entry.crc.sum(), field(entry.deflated), field(entry.size)] {
                directory.extend(value.to_le_bytes());
            }
            directory.extend((entry.name.len() as u16).to_le_bytes());
            directory.extend(if zip64 { 28u16 } else { 0 }.to_le_bytes());
            // Comment, disk and attributes.
            directory.extend([0; 10]);
            directory.extend(field(entry.at).to_le_bytes());
            directory.extend(entry.name.as_bytes());
            if zip64 {
                directory.extend(1u16.to_le_bytes());
                directory.extend(24u16.to_le_bytes());
                for value in [entry.size, entry.deflated, entry.at] {
                    directory.extend(value.to_le_bytes());
                }
            }
        }
        self.put(&directory)?;

        let size = directory.len() as u64;
        let zip64 = start >= self.limit;
        let mut end = Vec::new();
        if zip64 {
            end.extend(0x0606_4b50u32.to_le_bytes());
            end.extend(44u64.to_le_bytes());
            end.extend(45u16.to_le_bytes());
            end.extend(45u16.to_le_bytes());
            end.extend([0; 8]);
            for value in [u64::from(count), u64::from(count), size, start] {
                end.extend(value.to_le_bytes());
            }
            end.extend(0x0706_4b50u32.to_le_bytes());
            end.extend(0u32.to_le_bytes());
            end.extend(self.at.to_le_bytes());
            end.extend(1u32.to_le_bytes());
        }
        end.extend(0x0605_4b50u32.to_le_bytes());
        end.extend([0; 4]);
        end.extend(count.to_le_bytes());
        end.extend(count.to_le_bytes());
        end.extend((size as u32).to_le_bytes());
        end.extend(if zip64 { u32::MAX } else { start as u32 }.to_le_bytes());
        end.extend(0u16.to_le_bytes());
        self.put(&end)
    }
}

impl Entry {
    fn needs_zip64(&self, limit: u64) -> bool {
        self.size.max(self.deflated).max(self.at) >= limit
    }
}

/// The fields a local header and the directory share: version needed, flags
/// (sizes after the data), method (Deflate), time and date (1980-01-01, so
/// the same data gives the same file).
fn entry_kind(zip64: bool) -> [u8; 10] {
    let (version, flags) = if zip64 { (45, 8) } else { (20, 0) };
    [version, 0, flags, 0, 8, 0, 0, 0, 0x21, 0]
}

#[cfg(test)]
mod tests {
    use std::io::{Cursor, Read};

    use mssql_tds::datatypes::column_values::ColumnValues;
    use mssql_tds::datatypes::sql_string::SqlString;
    use proptest::collection::vec;
    use proptest::prelude::*;

    use super::*;
    use crate::results::SortDirection;

    fn set(names: &[&str], rows: impl IntoIterator<Item = Vec<Option<String>>>) -> ResultSet {
        let column = |name: &&str| ResultColumn {
            name: name.to_string(),
            kind: ColumnKind::Text,
        };
        let mut set = ResultSet::new(names.iter().map(column).collect());
        for row in rows {
            let value = |text: Option<String>| {
                text.map_or(ColumnValues::Null, |text| {
                    ColumnValues::String(SqlString::from_utf8_string(text))
                })
            };
            set.push_row(&row.into_iter().map(value).collect::<Vec<_>>(), 1024 * 1024);
        }
        set
    }

    /// What Excel makes of `_xHHHH_` in a cell.
    fn unescape(text: &str) -> String {
        let mut out = String::new();
        let mut rest = text;
        while let Some(c) = rest.chars().next() {
            if is_escape(rest.as_bytes()) {
                let code = u32::from_str_radix(&rest[2..6], 16).unwrap();
                out.push(char::from_u32(code).unwrap());
                rest = &rest[7..];
            } else {
                out.push(c);
                rest = &rest[c.len_utf8()..];
            }
        }
        out
    }

    /// Every cell of the workbook, checked to sit where its reference says.
    fn read(file: Vec<u8>) -> Vec<Vec<Option<String>>> {
        let mut zip = zip::ZipArchive::new(Cursor::new(file)).unwrap();
        for index in 0..zip.len() {
            // Reading to the end checks the CRC.
            let mut xml = String::new();
            zip.by_index(index)
                .unwrap()
                .read_to_string(&mut xml)
                .unwrap();
            roxmltree::Document::parse(&xml).unwrap();
        }
        let mut xml = String::new();
        zip.by_name("xl/worksheets/sheet1.xml")
            .unwrap()
            .read_to_string(&mut xml)
            .unwrap();
        let sheet = roxmltree::Document::parse(&xml).unwrap();
        let elements = |node: roxmltree::Node<'_, '_>, name: &str| {
            node.descendants()
                .filter(|n| {
                    n.has_tag_name((
                        "http://schemas.openxmlformats.org/spreadsheetml/2006/main",
                        name,
                    ))
                })
                .map(|n| n.id())
                .collect::<Vec<_>>()
        };
        elements(sheet.root(), "row")
            .into_iter()
            .enumerate()
            .map(|(row, id)| {
                elements(sheet.get_node(id).unwrap(), "c")
                    .into_iter()
                    .enumerate()
                    .map(|(column, id)| {
                        let cell = sheet.get_node(id).unwrap();
                        assert_eq!(
                            cell.attribute("r"),
                            Some(format!("{}{}", column_letters(column), row + 1).as_str())
                        );
                        elements(cell, "t").first().map(|&id| {
                            assert_eq!(cell.attribute("t"), Some("inlineStr"));
                            unescape(sheet.get_node(id).unwrap().text().unwrap_or(""))
                        })
                    })
                    .collect()
            })
            .collect()
    }

    fn workbook(set: &ResultSet) -> Vec<u8> {
        let mut out = Cursor::new(Vec::new());
        set.write_xlsx(&mut out).unwrap();
        out.into_inner()
    }

    #[test]
    fn formatted_sheet_preserves_types_and_structure() {
        let kinds = [ColumnKind::Text, ColumnKind::Number, ColumnKind::Date];
        let mut set = ResultSet::new(
            kinds
                .into_iter()
                .map(|kind| ResultColumn {
                    name: format!("{kind:?}"),
                    kind,
                })
                .collect(),
        );
        for row in [
            ["00123", "-12.50", "2026-12-30 12:00:00.123"],
            ["=1+1", "1234567890123456", "2026-12-30 12:00:00.1234567"],
            [&"W".repeat(80), "123456789012345", "1900-03-01"],
        ] {
            set.push_row(
                &row.map(|s| ColumnValues::String(SqlString::from_utf8_string(s.into()))),
                1024,
            );
        }
        let mut zip = zip::ZipArchive::new(Cursor::new(workbook(&set))).unwrap();
        let mut xml = String::new();
        zip.by_name("xl/worksheets/sheet1.xml")
            .unwrap()
            .read_to_string(&mut xml)
            .unwrap();
        let doc = roxmltree::Document::parse(&xml).unwrap();
        let first = |tag: &str| {
            doc.descendants()
                .find(|n| n.tag_name().name() == tag)
                .unwrap()
        };
        assert_eq!(first("pane").attribute("state"), Some("frozen"));
        assert_eq!(first("autoFilter").attribute("ref"), Some("A1:C4"));
        assert_eq!(first("col").attribute("width"), Some("60"));
        let cell = |addr: &str| {
            doc.descendants()
                .find(|n| n.attribute("r") == Some(addr))
                .unwrap()
        };
        let value = |addr: &str| {
            cell(addr)
                .descendants()
                .find(|n| n.is_text())
                .unwrap()
                .text()
                .unwrap()
        };
        assert_eq!(cell("A1").attribute("s"), Some("1"));
        assert_eq!(cell("A2").attribute("s"), Some("2"));
        assert_eq!(cell("A3").attribute("s"), Some("3"));
        assert_eq!(value("A2"), "00123");
        assert_eq!(value("A3"), "=1+1");
        assert_eq!(cell("B2").attribute("s"), Some("22"));
        assert_eq!(value("B2"), "-12.50");
        assert_eq!(cell("B3").attribute("t"), Some("inlineStr"));
        assert_eq!(cell("B4").attribute("t"), None);
        assert_eq!(cell("C2").attribute("s"), Some("12"));
        assert_eq!(cell("C3").attribute("t"), Some("inlineStr"));
        assert_eq!(value("C4"), "61");
        let mut styles = String::new();
        zip.by_name("xl/styles.xml")
            .unwrap()
            .read_to_string(&mut styles)
            .unwrap();
        let styles = roxmltree::Document::parse(&styles).unwrap();
        let formats = styles
            .descendants()
            .find(|n| n.tag_name().name() == "cellXfs")
            .unwrap();
        assert_eq!(formats.children().filter(|n| n.is_element()).count(), 50);
    }

    #[test]
    fn native_values_have_lossless_fallbacks() {
        for literal in [
            "0001",
            "=2",
            "1e10",
            "0.0000000000000001",
            "-0",
            "999999999999999.9",
        ] {
            assert_eq!(values::number_scale(literal), None);
        }
        assert_eq!(values::number_scale("0.000000000000001"), Some(15));
        assert_eq!(values::temporal("1900-02-28"), Some((8, 59.0)));
        assert_eq!(values::temporal("1900-01-01"), Some((8, 1.0)));
        assert_eq!(values::temporal("12:00:00"), Some((14, 0.5)));
        assert_eq!(values::temporal("1899-12-31"), None);
        assert_eq!(values::temporal("2025-01-01 10:20:30 +01:00"), None);
    }

    #[test]
    fn keeps_every_text_exactly() {
        let texts = [
            None,
            Some(""),
            Some(" padded\t"),
            Some("=1+1"),
            Some("99999999999999999999999999999999999999"),
            Some("a<b>&\"c\" ]]>"),
            Some("one\r\n\nthree\r"),
            Some("_x0041_ bell\u{7} \0\u{1f}"),
            Some("_x00G1_ _x0041 __x000d__"),
            Some("_x0041"),
            Some("è漢字😀"),
            Some("\u{fffd}\u{fffe}\u{ffff}\u{feff}\u{85}"),
        ];
        let row: Vec<Option<String>> = texts.iter().map(|text| text.map(String::from)).collect();
        let names = [
            "=SUM(A1)", "", "a&b", "_x000D_", "e", "f", "g", "h", "i", "j", "k", "l",
        ];
        let header = names.iter().map(|name| Some(name.to_string())).collect();
        assert_eq!(read(workbook(&set(&names, [row.clone()]))), [header, row]);
    }

    #[test]
    fn writes_every_row_once_in_the_order_shown() {
        let rows = (0..30_000).map(|i| {
            vec![
                Some(format!("{:05}", i * 7919 % 30_000)),
                (i % 7 > 0).then(|| format!("row {i}")),
            ]
        });
        let mut set = set(&["Key", "Row"], rows);
        set.sort(Some((0, SortDirection::Descending)));
        let read = read(workbook(&set));
        assert_eq!(read.len(), 30_001);
        for (row, cells) in read[1..].iter().enumerate() {
            let shown = [0, 1].map(|column| set.cell(row, column).unwrap().text);
            assert!(cells[..] == shown, "row {row}: {cells:?}");
        }
        assert_eq!(read[1][0].as_deref(), Some("29999"));
    }

    /// The app and this crate alone build flate2 with different compressors
    /// (velopack turns zlib-rs on): run with `--workspace` to test the app's.
    #[test]
    fn pieces_of_any_size_follow_one_another_in_one_stream() {
        let mut seed = 0x9e37_79b9_7f4a_7c15u64;
        let mut stream = Vec::new();
        let mut expected = String::new();
        for size in (0..400_000).step_by(3989) {
            let text: String = (0..size)
                .map(|_| {
                    seed ^= seed << 13;
                    seed ^= seed >> 7;
                    seed ^= seed << 17;
                    char::from(b'0' + (seed % 64) as u8)
                })
                .collect();
            stream.extend(Piece::deflate(&text).unwrap().deflated);
            expected.push_str(&text);
        }
        stream.extend(STREAM_END);
        let mut inflated = String::new();
        flate2::read::DeflateDecoder::new(&stream[..])
            .read_to_string(&mut inflated)
            .unwrap();
        assert!(inflated == expected);
    }

    #[test]
    fn an_empty_set_is_a_workbook_with_its_header() {
        assert_eq!(
            read(workbook(&set(&["A", "B"], []))),
            [[Some("A".into()), Some("B".into())]]
        );
    }

    #[test]
    fn zip64_fields_appear_only_when_needed_and_read_back() {
        let rows: Vec<_> = (0..500).map(|i| vec![Some(format!("value {i}"))]).collect();
        let set = set(&["A"], rows);
        let plain = workbook(&set);
        let expected = read(plain.clone());
        assert!(!plain.windows(4).any(|bytes| bytes == [0x50, 0x4b, 6, 6]));
        // Only the sheet, every entry, and the directory's place.
        for limit in [10_000, 100, 0] {
            let mut out = Cursor::new(Vec::new());
            set.write_workbook(&mut out, limit).unwrap();
            let file = out.into_inner();
            assert!(file != plain);
            assert_eq!(read(file), expected, "limit {limit}");
        }
    }

    #[test]
    fn refuses_what_excel_cannot_hold_before_writing() {
        let refusal = |set: &ResultSet| {
            let mut out = Cursor::new(Vec::new());
            let error = set.write_xlsx(&mut out).unwrap_err();
            assert_eq!(error.kind(), io::ErrorKind::InvalidData);
            assert!(out.into_inner().is_empty());
            error.to_string()
        };
        // The limit counts UTF-16 units: this is 32,767 of them, in more bytes.
        let longest = format!("{}x", "😀".repeat(16_383));
        workbook(&set(&["A"], [vec![Some(longest.clone())]]));
        let mut long = set(
            &["A", "B"],
            [
                vec![Some("1".into()), Some(longest.clone() + "x")],
                vec![Some("2".into()), Some(longest.clone() + "yy")],
            ],
        );
        assert!(
            refusal(&long)
                .starts_with("Row 1, column B: Excel cells hold at most 32,767 characters.")
        );
        long.sort(Some((0, SortDirection::Descending)));
        assert!(refusal(&long).starts_with("Row 1, column B"));
        assert!(refusal(&set(&[&(longest + "x")], [])).starts_with("Row 0, column A"));

        let mut clipped = set(&["A"], []);
        clipped.push_row(
            &[ColumnValues::String(SqlString::from_utf8_string(
                "clipped".into(),
            ))],
            2,
        );
        assert!(refusal(&clipped).contains("truncated values"));

        let mut full = set(&["A"], []);
        for _ in 0..MAX_ROWS - 1 {
            full.push_row(&[ColumnValues::Null], 1);
        }
        full.write_xlsx(&mut Cursor::new(Vec::new())).unwrap();
        full.push_row(&[ColumnValues::Null], 1);
        assert_eq!(
            refusal(&full),
            "Excel worksheet row limit reached. Export CSV instead."
        );
    }

    #[test]
    fn columns_are_named_like_excel() {
        let names = [0, 25, 26, 51, 52, 701, 702, 16_383].map(column_letters);
        assert_eq!(names, ["A", "Z", "AA", "AZ", "BA", "ZZ", "AAA", "XFD"]);
    }

    /// The text Excel shows for the number `value` in style `xf` of the
    /// workbook, by its number format: digits, or a serial of the 1900 calendar.
    fn shown(xf: usize, value: f64) -> String {
        let styles = roxmltree::Document::parse(STYLES).unwrap();
        let formats = styles
            .descendants()
            .find(|n| {
                n.has_tag_name((
                    "http://schemas.openxmlformats.org/spreadsheetml/2006/main",
                    "cellXfs",
                ))
            })
            .unwrap();
        let id = formats
            .children()
            .filter(|n| n.is_element())
            .nth(xf)
            .unwrap()
            .attribute("numFmtId")
            .unwrap();
        let format = styles
            .descendants()
            .find(|n| n.tag_name().name() == "numFmt" && n.attribute("numFmtId") == Some(id))
            .unwrap()
            .attribute("formatCode")
            .unwrap();
        if format.starts_with('0') {
            let scale = format.split_once('.').map_or(0, |(_, zeros)| zeros.len());
            return format!("{value:.scale$}");
        }
        let millis = (value * 86_400_000.0).round() as i64;
        let (day, millis) = (millis / 86_400_000, millis % 86_400_000);
        let mut text = String::new();
        if format.starts_with("yyyy-mm-dd") {
            assert_ne!(day, 60, "1900-02-29 is no date");
            let date = chrono::NaiveDate::from_ymd_opt(1899, 12, 31).unwrap()
                + chrono::Days::new((day - i64::from(day > 60)) as u64);
            text += &date.format("%Y-%m-%d").to_string();
        }
        if format.contains("hh:mm:ss") {
            let seconds = millis / 1000;
            let gap = if text.is_empty() { "" } else { " " };
            text += &format!(
                "{gap}{:02}:{:02}:{:02}",
                seconds / 3600,
                seconds / 60 % 60,
                seconds % 60
            );
        }
        if format.ends_with(".000") {
            text += &format!(".{:03}", millis % 1000);
        } else {
            assert_eq!(millis % 1000, 0, "{format} hides milliseconds");
        }
        text
    }

    /// A decimal as SQL Server prints it, often near the 15 digits Excel keeps.
    fn number() -> impl Strategy<Value = String> {
        let whole = prop_oneof![Just("0".to_string()), "[1-9][0-9]{0,8}", "[1-9][0-9]{0,37}"];
        let fraction = prop_oneof![
            Just(String::new()),
            "\\.0{1,4}",
            "\\.[0-9]{1,8}",
            "\\.[0-9]{1,38}"
        ];
        ("-?", whole, fraction).prop_map(|(sign, whole, fraction)| sign + &whole + &fraction)
    }

    /// A date, a time, both, or both with an offset, at every SQL scale.
    fn temporal() -> impl Strategy<Value = String> {
        let day = |from, to| {
            (
                chrono::NaiveDate::from_ymd_opt(from, 1, 1).unwrap(),
                chrono::NaiveDate::from_ymd_opt(to, 12, 31).unwrap(),
            )
        };
        let date = |(from, to): (chrono::NaiveDate, chrono::NaiveDate)| {
            (0..=(to - from).num_days())
                .prop_map(move |days| (from + chrono::Duration::days(days)).to_string())
        };
        // Around the day Excel makes up, the ordinary years, and all of them.
        let date = prop_oneof![
            date(day(1899, 1900)),
            date(day(1950, 2050)),
            date(day(1, 9999))
        ];
        let fraction = prop_oneof![
            Just(String::new()),
            "\\.[0-9]{1,3}",
            "\\.[0-9]{3}0{1,4}",
            "\\.[0-9]{4,7}"
        ];
        let clock = (0..24u32, 0..60u32, 0..60u32, fraction)
            .prop_map(|(h, m, s, f)| format!("{h:02}:{m:02}:{s:02}{f}"));
        (date, clock, 0..4).prop_map(|(date, clock, parts)| match parts {
            0 => date,
            1 => clock,
            2 => format!("{date} {clock}"),
            _ => format!("{date} {clock} +02:00"),
        })
    }

    proptest! {
        /// Whatever a cell becomes, it still reads as the value SQL Server sent.
        #[test]
        fn every_cell_shows_the_value_it_was_given(
            rows in vec((
                // Not `_xHHHH` right before a control character: its own escape
                // then completes the literal one, and Excel misreads both.
                proptest::option::of(".{0,12}|(_x[0-9A-Fa-f]{4}_|[\\x00-\\x1f\u{fffe}\u{ffff}&<>]){0,4}"),
                proptest::option::of(number()),
                proptest::option::of(temporal()),
            ), 1..12)
        ) {
            let kinds = [ColumnKind::Text, ColumnKind::Number, ColumnKind::Date];
            let mut set = ResultSet::new(kinds.map(|kind| ResultColumn { name: format!("{kind:?}"), kind }).into());
            let rows: Vec<[Option<String>; 3]> = rows.into_iter().map(|(a, b, c)| [a, b, c]).collect();
            for row in &rows {
                set.push_row(&row.clone().map(|text| {
                    text.map_or(ColumnValues::Null, |text| ColumnValues::String(SqlString::from_utf8_string(text)))
                }), 1024);
            }
            let file = workbook(&set);
            let inline = read(file.clone());
            let mut xml = String::new();
            zip::ZipArchive::new(Cursor::new(file)).unwrap()
                .by_name("xl/worksheets/sheet1.xml").unwrap().read_to_string(&mut xml).unwrap();
            let sheet = roxmltree::Document::parse(&xml).unwrap();
            let mut cells = sheet.descendants().filter(|n| n.tag_name().name() == "c").skip(kinds.len());
            for (number, row) in rows.iter().enumerate() {
                for (column, given) in row.iter().enumerate() {
                    let cell = cells.next().unwrap();
                    let Some(value) = cell.children().find(|n| n.tag_name().name() == "v") else {
                        prop_assert_eq!(&inline[number + 1][column], given);
                        continue;
                    };
                    let value = value.text().unwrap().parse().unwrap();
                    let shown = shown(cell.attribute("s").unwrap().parse().unwrap(), value);
                    let given = given.as_deref().unwrap();
                    if kinds[column] == ColumnKind::Date && given.contains('.') {
                        // The format always has three decimals; SQL has the column's scale.
                        prop_assert_eq!(shown.trim_end_matches('0'), given.trim_end_matches('0'));
                    } else {
                        prop_assert_eq!(shown, given);
                    }
                }
            }
        }

        /// Text is the fallback only for what Excel would round or misread.
        #[test]
        fn numbers_are_native_when_excel_has_the_digits(text in number()) {
            let digits = text.trim_start_matches('-');
            // Every decimal counts, zeros too: the cell keeps the column's scale.
            let kept = digits.trim_start_matches('0').bytes().filter(u8::is_ascii_digit).count();
            let negative_zero = text.starts_with('-') && !text.bytes().any(|b| (b'1'..=b'9').contains(&b));
            prop_assert_eq!(values::number_scale(&text).is_some(), kept <= 15 && !negative_zero);
        }

        #[test]
        fn dates_and_times_are_native_when_excel_has_the_instant(text in temporal()) {
            let fraction = text.split_once('.').map_or("", |(_, fraction)| fraction);
            let dated = text.as_bytes()[4] == b'-';
            let sub_millisecond = fraction.len() > 3 && fraction[3..].contains(|c| c != '0');
            // From serial 1,000,000 a double shown with 15 digits has no milliseconds.
            let far = dated && text[..10] > *"4637-11-25" && fraction.contains(|c| c != '0');
            let excel_has_it = !text.contains('+') && !(dated && text[..4] < *"1900") && !sub_millisecond && !far;
            prop_assert_eq!(values::temporal(&text).is_some(), excel_has_it);
        }
    }
}
