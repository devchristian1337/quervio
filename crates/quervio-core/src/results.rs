//! Result Sets kept on the Rust side (docs/adr/0001-result-set-nel-backend-rust.md):
//! every cell's display text in a few large buffers (Segments), so a million
//! rows stay compact, and the grid only ever asks for the window it shows.

use std::borrow::Cow;
use std::cmp::Ordering;
use std::io::{self, Write};
use std::ops::Range;
use std::sync::atomic::{AtomicU64, Ordering as AtomicOrdering};
use std::sync::{Arc, RwLock};

use mssql_tds::datatypes::column_values::{
    ColumnValues, SqlDate, SqlDateTime, SqlDateTime2, SqlDateTimeOffset, SqlMoney,
    SqlSmallDateTime, SqlSmallMoney, SqlTime, SqlXml,
};
use mssql_tds::datatypes::decoder::DecimalParts;
use mssql_tds::datatypes::row_writer::RowWriter;
use mssql_tds::datatypes::sql_json::SqlJson;
use mssql_tds::datatypes::sql_string::EncodingType;
use mssql_tds::datatypes::sql_vector::SqlVector;
use rayon::prelude::*;
use serde::Serialize;
use uuid::Uuid;

use crate::format::{write_hex, write_text, write_value};

/// A Result Set that an Execution writes while the grid reads it.
pub type SharedResultSet = Arc<RwLock<ResultSet>>;

/// The Result Sets of a Query Tab's latest Execution, shared between the
/// Execution writing them and the grid reading them. Each has its own lock, and
/// the list is held only to find one: a copy, an export or a sort of a finished
/// Result Set never holds up the one still streaming.
#[derive(Debug, Clone, Default)]
pub struct SharedResults(Arc<RwLock<Vec<SharedResultSet>>>);

impl SharedResults {
    pub fn len(&self) -> usize {
        self.0.read().expect("lock poisoned").len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// The Result Set at `index`, in the order the Server sent them.
    pub fn get(&self, index: usize) -> Option<SharedResultSet> {
        self.0.read().expect("lock poisoned").get(index).cloned()
    }

    /// Adds `set` after the others and returns it, to be filled.
    pub fn push(&self, set: ResultSet) -> SharedResultSet {
        let set = Arc::new(RwLock::new(set));
        self.0
            .write()
            .expect("lock poisoned")
            .push(Arc::clone(&set));
        set
    }

    /// Lets go of every Result Set; whoever is reading one finishes on it.
    pub fn clear(&self) {
        self.0.write().expect("lock poisoned").clear();
    }
}

#[derive(Debug, Clone, Copy)]
pub struct ResultLimits {
    /// Rows kept per Result Set; reaching it stops the Execution.
    pub max_rows: usize,
    /// Bytes of display text kept per cell; longer values are clipped.
    pub max_cell_bytes: usize,
}

impl Default for ResultLimits {
    fn default() -> Self {
        Self {
            max_rows: 1_000_000,
            max_cell_bytes: 2 * 1024 * 1024,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResultColumn {
    pub name: String,
    pub kind: ColumnKind,
}

/// What a column holds, for sorting and for right-aligning numbers.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ColumnKind {
    Number,
    /// Dates and times, written so that text order is time order.
    Date,
    Binary,
    #[default]
    Text,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SortDirection {
    Ascending,
    Descending,
}

/// Which way a search goes from where it starts.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SearchDirection {
    Forwards,
    Backwards,
}

/// Whether a copy starts with the column names.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Headers {
    Omitted,
    Included,
}

/// One cell's text, or NULL.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CellValue {
    pub text: Option<String>,
    /// The value was longer than the per-cell limit and was cut.
    pub clipped: bool,
}

/// Rows a Segment takes before the next one starts, unless its text reaches
/// SEGMENT_TEXT first. One buffer for a whole Result Set would be copied in
/// full each time it grows, hundreds of MB under the write lock while the
/// grid waits to read.
const SEGMENT_ROWS: usize = 8192;
const SEGMENT_TEXT: usize = 256 * 1024 * 1024;

/// Text a thread renders at a time in a copy or an export: enough to be worth
/// handing out, little enough that the pieces waiting to be written stay small.
const PIECE_TEXT: usize = 1024 * 1024;
const PIECE_ROWS: usize = 8192;

/// Rows a search reads one by one before it scans the whole Result Set: the
/// next match is usually near, and then nothing else needs to be read.
const FIND_NEARBY_ROWS: usize = 512;

/// Consecutive rows of a Result Set.
#[derive(Debug, Default)]
struct Segment {
    first_row: usize,
    rows: usize,
    text: String,
    /// End offset in `text` of each cell, row-major.
    ends: Vec<u64>,
}

#[derive(Debug)]
pub struct ResultSet {
    /// Unique per set, so a sort computed outside the lock is applied only to
    /// the set it was computed on.
    id: u64,
    columns: Vec<ResultColumn>,
    segments: Vec<Segment>,
    rows: usize,
    /// NULL and clipped cells by index over the whole set, row-major.
    nulls: BitSet,
    clipped: BitSet,
    /// Display order of the rows while sorted: `order[shown] = stored`.
    order: Option<Vec<u32>>,
}

impl ResultSet {
    pub fn has_clipped_cells(&self) -> bool {
        self.clipped.0.iter().any(|word| *word != 0)
    }

    /// A file with cut values would pass for complete data.
    pub(crate) fn refuse_clipped(&self) -> io::Result<()> {
        if self.has_clipped_cells() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "This result contains truncated values. Increase the cell limit and rerun the query before exporting.",
            ));
        }
        Ok(())
    }

    pub fn write_csv(&self, out: &mut impl Write) -> io::Result<()> {
        self.refuse_clipped()?;
        let formula_error = || {
            io::Error::new(
                io::ErrorKind::InvalidData,
                "CSV contains formula-like text in a value or column name. Export as Excel (.xlsx) to preserve it safely as text.",
            )
        };
        if self.columns.iter().any(|c| is_spreadsheet_formula(&c.name)) {
            return Err(formula_error());
        }
        let formula = self.segments.par_iter().any(|segment| {
            let mut start = 0;
            segment.ends.iter().any(|&end| {
                let text = &segment.text[start..end as usize];
                start = end as usize;
                is_spreadsheet_formula(text)
            })
        });
        if formula {
            return Err(formula_error());
        }
        fn field(out: &mut String, value: Option<&str>, escape: bool) {
            out.push('"');
            match value {
                None => out.push_str(r"\N"),
                Some(text) => {
                    if escape && text.starts_with('\\') {
                        out.push('\\');
                    }
                    let mut parts = text.split('"');
                    out.push_str(parts.next().unwrap_or_default());
                    for part in parts {
                        out.push_str("\"\"");
                        out.push_str(part);
                    }
                }
            }
            out.push('"');
        }
        out.write_all(&[0xef, 0xbb, 0xbf])?;
        let mut header = String::new();
        for (i, column) in self.columns.iter().enumerate() {
            if i > 0 {
                header.push(',');
            }
            field(&mut header, Some(&column.name), false);
        }
        header.push_str("\r\n");
        out.write_all(header.as_bytes())?;
        self.render_rows(
            std::slice::from_ref(&(0..self.row_count())),
            |row, piece| {
                for column in 0..self.columns.len() {
                    if column > 0 {
                        piece.push(',');
                    }
                    field(piece, row.text(column), true);
                }
                piece.push_str("\r\n");
            },
            |piece| out.write_all(piece.as_bytes()),
        )
    }

    /// Renders displayed rows on every core and hands the pieces to `write`
    /// in order.
    fn render_rows(
        &self,
        rows: &[Range<usize>],
        render: impl Fn(StoredRow, &mut String) + Sync,
        mut write: impl FnMut(&str) -> io::Result<()>,
    ) -> io::Result<()> {
        self.render_pieces(
            rows,
            0,
            |_, row, piece| render(row, piece),
            |piece| piece,
            |piece| write(&piece),
        )
    }

    /// `render_rows` where each piece also goes through `finish` on the core
    /// that rendered it, a few at a time, so the text of a whole Result Set
    /// is never held twice by an export. `render` gets the displayed row's
    /// number too; `markup` is about how many bytes it adds to a row's text.
    pub(crate) fn render_pieces<T: Send>(
        &self,
        rows: &[Range<usize>],
        markup: usize,
        render: impl Fn(usize, StoredRow, &mut String) + Sync,
        finish: impl Fn(String) -> T + Sync,
        mut write: impl FnMut(T) -> io::Result<()>,
    ) -> io::Result<()> {
        let text: usize = self.segments.iter().map(|segment| segment.text.len()).sum();
        let row_text = text / self.rows.max(1) + 1 + markup;
        let piece_rows = (PIECE_TEXT / row_text).clamp(1, PIECE_ROWS);
        let mut pieces = rows.iter().flat_map(|range| {
            range
                .clone()
                .step_by(piece_rows)
                .map(|start| start..(start + piece_rows).min(range.end))
        });
        let at_once = rayon::current_num_threads() * 2;
        loop {
            let group: Vec<Range<usize>> = pieces.by_ref().take(at_once).collect();
            if group.is_empty() {
                return Ok(());
            }
            let rendered: Vec<T> = group
                .into_par_iter()
                .map(|range| {
                    let mut piece = String::with_capacity(range.len() * (row_text + row_text / 4));
                    for row in range {
                        render(row, self.shown_row(row), &mut piece);
                    }
                    finish(piece)
                })
                .collect();
            for piece in rendered {
                write(piece)?;
            }
        }
    }

    pub fn new(columns: Vec<ResultColumn>) -> Self {
        static NEXT_ID: AtomicU64 = AtomicU64::new(0);
        Self {
            id: NEXT_ID.fetch_add(1, AtomicOrdering::Relaxed),
            columns,
            segments: Vec::new(),
            rows: 0,
            nulls: BitSet::default(),
            clipped: BitSet::default(),
            order: None,
        }
    }

    /// The stored row shown at `row`. Rows read after a sort keep their place
    /// at the end.
    fn stored(&self, row: usize) -> usize {
        match &self.order {
            Some(order) => order.get(row).map_or(row, |&stored| stored as usize),
            None => row,
        }
    }

    /// Orders the rows by one column, NULLs last in both directions, or back
    /// to the order the Server sent with `None`. Ties keep the Server's order.
    pub fn sort(&mut self, by: Option<(usize, SortDirection)>) {
        let order = self.sorted(by);
        self.apply(order);
    }

    /// The order `sort` would give, computed without changing the set, so the
    /// caller needs only a read lock while it runs; `apply` installs it.
    pub fn sorted(&self, by: Option<(usize, SortDirection)>) -> SortOrder {
        SortOrder {
            set: self.id,
            order: by
                .filter(|(column, _)| *column < self.columns.len())
                .map(|(column, direction)| self.order_by(column, direction)),
        }
    }

    /// Installs an order from `sorted`. False when it was computed on another
    /// set: the Result Sets were replaced meanwhile.
    pub fn apply(&mut self, order: SortOrder) -> bool {
        if order.set != self.id {
            return false;
        }
        self.order = order.order;
        true
    }

    fn order_by(&self, column: usize, direction: SortDirection) -> Vec<u32> {
        let rows = self.row_count();
        let kind = self.columns[column].kind;
        let directed = |ordering: Ordering| match direction {
            SortDirection::Ascending => ordering,
            SortDirection::Descending => ordering.reverse(),
        };
        // NULLs go last in both directions, in the Server's order.
        let nulls: Vec<u32> = (0..rows)
            .filter(|row| self.is_null(*row, column))
            .map(|row| row as u32)
            .collect();
        let mut values: Vec<(&str, u32)> = (0..rows)
            .into_par_iter()
            .filter_map(|row| self.cell_text(row, column).map(|text| (text, row as u32)))
            .collect();
        // Each value's sort key is worked out once, next to its row, and the
        // rows sorted by it. The row number breaks ties: the Server's order
        // is kept, as a stable sort would, without its extra copying.
        let mut order: Vec<u32> = match kind {
            ColumnKind::Number => {
                // Exact: bigint beyond 2^53 and decimal(38, s) would tie as f64.
                let exact: Option<Vec<(Decimal, u32)>> = values
                    .par_iter()
                    .map(|&(text, row)| Some((Decimal::parse(text)?, row)))
                    .collect();
                if let Some(mut keyed) = exact {
                    keyed.par_sort_unstable_by(|a, b| directed(a.0.cmp(&b.0)).then(a.1.cmp(&b.1)));
                    keyed.into_par_iter().map(|(_, row)| row).collect()
                } else {
                    // Numbers compare as numbers; text that does not parse goes after them, by text.
                    let mut keyed: Vec<(Option<f64>, &str, u32)> = values
                        .into_par_iter()
                        .map(|(text, row)| {
                            (text.parse::<f64>().ok().filter(|n| !n.is_nan()), text, row)
                        })
                        .collect();
                    keyed.par_sort_unstable_by(|a, b| {
                        let ordering = match (a.0, b.0) {
                            (Some(x), Some(y)) => x.total_cmp(&y),
                            (Some(_), None) => Ordering::Less,
                            (None, Some(_)) => Ordering::Greater,
                            (None, None) => a.1.cmp(b.1),
                        };
                        directed(ordering).then(a.2.cmp(&b.2))
                    });
                    keyed.into_par_iter().map(|(_, _, row)| row).collect()
                }
            }
            ColumnKind::Date | ColumnKind::Binary => {
                // datetimeoffset shows local time and offset: order by the instant.
                let instants: Option<Vec<((i64, &str), u32)>> = match kind {
                    ColumnKind::Date => values
                        .par_iter()
                        .map(|&(text, row)| Some((offset_instant(text)?, row)))
                        .collect(),
                    _ => None,
                };
                if let Some(mut keyed) = instants {
                    keyed.par_sort_unstable_by(|a, b| directed(a.0.cmp(&b.0)).then(a.1.cmp(&b.1)));
                    keyed.into_par_iter().map(|(_, row)| row).collect()
                } else {
                    values.par_sort_unstable_by(|a, b| directed(a.0.cmp(b.0)).then(a.1.cmp(&b.1)));
                    values.into_par_iter().map(|(_, row)| row).collect()
                }
            }
            ColumnKind::Text => {
                // Case-insensitive. ASCII text is lowercased while comparing,
                // with nothing copied; other text is folded once (fold_case).
                // The first bytes, already lowercased, settle most comparisons
                // without reading the text itself.
                let mut keyed: Vec<(u64, Cow<str>, &str, u32)> = values
                    .into_par_iter()
                    .map(|(text, row)| {
                        let key = match text.is_ascii() {
                            true => Cow::Borrowed(text),
                            false => fold_case(text),
                        };
                        (sort_prefix(&key), key, text, row)
                    })
                    .collect();
                keyed.par_sort_unstable_by(|a, b| {
                    // UTF-8 byte order is code point order, so comparing the
                    // folded bytes is comparing the lowercased characters.
                    let folded = a.0.cmp(&b.0).then_with(|| {
                        // The same value, as in a column of few: nothing to fold.
                        if a.2 == b.2 {
                            return Ordering::Equal;
                        }
                        a.1.bytes()
                            .map(|byte| byte.to_ascii_lowercase())
                            .cmp(b.1.bytes().map(|byte| byte.to_ascii_lowercase()))
                    });
                    directed(folded.then_with(|| a.2.cmp(b.2))).then(a.3.cmp(&b.3))
                });
                keyed.into_par_iter().map(|(_, _, _, row)| row).collect()
            }
        };
        order.extend(nulls);
        order
    }

    pub fn columns(&self) -> &[ResultColumn] {
        &self.columns
    }

    pub fn row_count(&self) -> usize {
        self.rows
    }

    /// The Segment new rows go into, started when the last one is full.
    fn open_segment(&mut self) -> usize {
        let full = self.segments.last().is_none_or(|segment| {
            segment.rows >= SEGMENT_ROWS || segment.text.len() >= SEGMENT_TEXT
        });
        if full {
            self.segments.push(Segment {
                first_row: self.rows,
                ..Segment::default()
            });
        }
        self.segments.len() - 1
    }

    pub fn push_row(&mut self, row: &[ColumnValues], max_cell_bytes: usize) {
        let width = self.columns.len();
        if width == 0 {
            return;
        }
        let base_cell = self.rows * width;
        let index = self.open_segment();
        let segment = &mut self.segments[index];
        for column in 0..width {
            let start = segment.text.len();
            // A short row still fills every column, as RowChunk::end_row does.
            match row
                .get(column)
                .and_then(|value| write_value(value, &mut segment.text))
            {
                None => self.nulls.set(base_cell + column),
                Some(_) if segment.text.len() - start > max_cell_bytes => {
                    let mut cut = start + max_cell_bytes;
                    while !segment.text.is_char_boundary(cut) {
                        cut -= 1;
                    }
                    segment.text.truncate(cut);
                    self.clipped.set(base_cell + column);
                }
                Some(_) => {}
            }
            segment.ends.push(segment.text.len() as u64);
        }
        segment.rows += 1;
        self.rows += 1;
    }

    /// Adds the complete rows of `chunk` and empties it, keeping its buffers
    /// for the next rows.
    pub fn append(&mut self, chunk: &mut RowChunk) {
        debug_assert_eq!(chunk.width, self.columns.len());
        let width = self.columns.len();
        let (text, cells, nulls, clipped) = chunk.complete;
        if width == 0 || cells == 0 {
            chunk.clear();
            return;
        }
        let rows = cells / width;
        let base_cell = self.rows * width;
        let index = self.open_segment();
        let segment = &mut self.segments[index];
        let base_text = segment.text.len() as u64;
        segment.text.push_str(&chunk.text[..text]);
        segment
            .ends
            .extend(chunk.ends[..cells].iter().map(|end| end + base_text));
        segment.rows += rows;
        self.rows += rows;
        for &cell in &chunk.nulls[..nulls] {
            self.nulls.set(base_cell + cell as usize);
        }
        for &cell in &chunk.clipped[..clipped] {
            self.clipped.set(base_cell + cell as usize);
        }
        chunk.clear();
    }

    fn is_null(&self, row: usize, column: usize) -> bool {
        self.nulls.get(row * self.columns.len() + column)
    }

    /// A stored row, its Segment looked up once for all its cells.
    fn stored_row(&self, row: usize) -> StoredRow<'_> {
        // Segments are in row order; most hold SEGMENT_ROWS rows.
        let segment = &self.segments[self.segments.partition_point(|s| s.first_row <= row) - 1];
        StoredRow {
            segment,
            nulls: &self.nulls,
            first_cell: row * self.columns.len(),
            first_end: (row - segment.first_row) * self.columns.len(),
        }
    }

    /// The stored row shown at `row`.
    pub(crate) fn shown_row(&self, row: usize) -> StoredRow<'_> {
        self.stored_row(self.stored(row))
    }

    fn cell_text(&self, row: usize, column: usize) -> Option<&str> {
        self.stored_row(row).text(column)
    }

    pub fn cell(&self, row: usize, column: usize) -> Option<CellValue> {
        if row >= self.row_count() || column >= self.columns.len() {
            return None;
        }
        let row = self.stored(row);
        Some(CellValue {
            text: self.cell_text(row, column).map(str::to_string),
            clipped: self.clipped.get(row * self.columns.len() + column),
        })
    }

    /// Finds a cell in display order, wrapping once. Coordinates are [column, row].
    pub fn find_cell(
        &self,
        query: &str,
        after: Option<[usize; 2]>,
        direction: SearchDirection,
    ) -> Option<[usize; 2]> {
        let width = self.columns.len();
        let cells = self.rows * width;
        if cells == 0 || query.is_empty() {
            return None;
        }
        let needle = fold_case(query);
        let anchor = after
            .filter(|&[column, row]| column < width && row < self.rows)
            .map(|[column, row]| row * width + column);
        let matches = |&index: &usize| {
            let text = self
                .cell_text(self.stored(index / width), index % width)
                .unwrap_or("NULL");
            contains_folded(text, &needle)
        };
        let nearby = FIND_NEARBY_ROWS * width;
        let split = match direction {
            SearchDirection::Backwards => anchor.unwrap_or(cells),
            SearchDirection::Forwards => anchor.map_or(0, |index| index + 1),
        };
        let found = match direction {
            SearchDirection::Backwards => (split.saturating_sub(nearby)..split).rev().find(matches),
            SearchDirection::Forwards => (split..cells.min(split + nearby)).find(matches),
        };
        let index = match found {
            Some(index) => index,
            None => {
                // Which rows match, whatever their order; then the first of
                // them from here on in the order shown.
                let rows = self.matching_rows(&needle);
                let in_matching_row = |cells: Range<usize>| {
                    (cells.start / width..cells.end.div_ceil(width))
                        .filter(|&row| rows.get(self.stored(row)))
                        .map(move |row| {
                            (row * width).max(cells.start)..((row + 1) * width).min(cells.end)
                        })
                };
                if direction == SearchDirection::Backwards {
                    let last = |cells| {
                        in_matching_row(cells)
                            .rev()
                            .find_map(|mut row| row.rfind(matches))
                    };
                    last(0..split).or_else(|| last(split..cells))
                } else {
                    let first =
                        |cells| in_matching_row(cells).find_map(|mut row| row.find(matches));
                    first(split..cells).or_else(|| first(0..split))
                }?
            }
        };
        Some([index % width, index / width])
    }

    /// The stored rows with a cell that contains `needle`, already folded.
    fn matching_rows(&self, needle: &str) -> BitSet {
        let width = self.columns.len();
        let in_null = "null".contains(needle);
        let found: Vec<Vec<usize>> = self
            .segments
            .par_iter()
            .map(|segment| segment.matching_rows(width, needle))
            .collect();
        let mut rows = BitSet::default();
        for row in found.into_iter().flatten() {
            rows.set(row);
        }
        if in_null {
            for cell in self.nulls.iter() {
                rows.set(cell / width);
            }
        }
        rows
    }

    /// Rows `start..start + count` in the binary form the grid decodes
    /// (src/lib/results.ts): `u32` row count, `u32` column count, then per
    /// cell a kind byte (0 text, 1 NULL, 2 text cut to `preview_chars`), a
    /// `u32` byte length and the UTF-8 bytes, all little-endian.
    pub fn window(&self, start: usize, count: usize, preview_chars: usize) -> Vec<u8> {
        let rows = start.min(self.row_count())..start.saturating_add(count).min(self.row_count());
        let width = self.columns.len();
        let mut out = Vec::with_capacity(8 + rows.len() * width * 16);
        out.extend_from_slice(&(rows.len() as u32).to_le_bytes());
        out.extend_from_slice(&(width as u32).to_le_bytes());
        for row in rows {
            let row = self.stored_row(self.stored(row));
            for column in 0..width {
                match row.text(column) {
                    None => {
                        out.push(1);
                        out.extend_from_slice(&0u32.to_le_bytes());
                    }
                    Some(text) => {
                        let (preview, cut) = match text.char_indices().nth(preview_chars) {
                            Some((end, _)) => (&text[..end], true),
                            None => (text, false),
                        };
                        out.push(if cut { 2 } else { 0 });
                        out.extend_from_slice(&(preview.len() as u32).to_le_bytes());
                        out.extend_from_slice(preview.as_bytes());
                    }
                }
            }
        }
        out
    }

    /// Tab-separated text of a block of cells, as SSMS copies it.
    pub fn copy_text(&self, rows: Range<usize>, columns: Range<usize>, headers: Headers) -> String {
        self.selection(&[rows], &[columns]).copy_text(headers)
    }

    /// A selection in displayed order. Keep ranges compact even for millions
    /// of selected rows; clamp and merge them before accessing stored cells.
    pub fn selection(
        &self,
        rows: &[Range<usize>],
        columns: &[Range<usize>],
    ) -> ResultSelection<'_> {
        ResultSelection {
            set: self,
            rows: selection_ranges(rows, self.row_count()),
            columns: selection_ranges(columns, self.columns.len()),
        }
    }

    /// A block of cells as a GitHub-flavoured Markdown table.
    pub fn write_markdown(
        &self,
        out: &mut impl Write,
        rows: Range<usize>,
        columns: Range<usize>,
    ) -> io::Result<()> {
        self.selection(&[rows], &[columns]).write_markdown(out)
    }

    pub fn markdown(&self, rows: Range<usize>, columns: Range<usize>) -> String {
        self.selection(&[rows], &[columns]).markdown()
    }
}

/// Selected rows and columns of one Result Set, including gaps between them.
/// Row indices refer to the current sort order, not to physical storage.
pub struct ResultSelection<'a> {
    set: &'a ResultSet,
    rows: Vec<Range<usize>>,
    columns: Vec<Range<usize>>,
}

fn selection_ranges(ranges: &[Range<usize>], bound: usize) -> Vec<Range<usize>> {
    let mut ranges: Vec<_> = ranges
        .iter()
        .map(|range| range.start.min(bound)..range.end.min(bound))
        .filter(|range| !range.is_empty())
        .collect();
    ranges.sort_unstable_by_key(|range| (range.start, range.end));
    let mut merged: Vec<Range<usize>> = Vec::new();
    for range in ranges {
        if let Some(last) = merged.last_mut()
            && range.start <= last.end
        {
            last.end = last.end.max(range.end);
        } else {
            merged.push(range);
        }
    }
    merged
}

impl ResultSelection<'_> {
    pub fn row_count(&self) -> usize {
        self.rows.iter().map(|range| range.len()).sum()
    }

    pub fn column_count(&self) -> usize {
        self.columns.iter().map(|range| range.len()).sum()
    }

    fn columns(&self) -> impl Iterator<Item = usize> + '_ {
        self.columns.iter().flat_map(|range| range.clone())
    }

    pub fn copy_text(&self, headers: Headers) -> String {
        let mut out = String::new();
        if self.columns.is_empty() {
            return out;
        }
        if headers == Headers::Included {
            let names: Vec<_> = self
                .columns()
                .map(|column| self.set.columns[column].name.as_str())
                .collect();
            out.push_str(&names.join("\t"));
            out.push_str("\r\n");
        }
        self.set
            .render_rows(
                &self.rows,
                |row, piece| {
                    for (i, column) in self.columns().enumerate() {
                        if i > 0 {
                            piece.push('\t');
                        }
                        piece.push_str(row.text(column).unwrap_or("NULL"));
                    }
                    piece.push_str("\r\n");
                },
                |piece| {
                    out.push_str(piece);
                    Ok(())
                },
            )
            .expect("writing to memory cannot fail");
        out
    }

    /// A block of cells as a GitHub-flavoured Markdown table, kept compact
    /// for LLM prompts: no padding, `|` escaped, line breaks as `<br>`, and
    /// NULL spelled out so it differs from an empty string.
    pub fn write_markdown(&self, out: &mut impl Write) -> io::Result<()> {
        if self.columns.is_empty() {
            return Ok(());
        }
        let names = self.columns().map(|column| {
            let c = &self.set.columns[column];
            if c.name.is_empty() {
                "(No column name)".to_string()
            } else {
                markdown_cell(&c.name)
            }
        });
        writeln!(out, "| {} |", names.collect::<Vec<_>>().join(" | "))?;
        writeln!(out, "|{}", "---|".repeat(self.column_count()))?;
        self.set.render_rows(
            &self.rows,
            |row, piece| {
                piece.push('|');
                for column in self.columns() {
                    piece.push(' ');
                    match row.text(column) {
                        Some(text) => push_markdown_cell(text, piece),
                        None => piece.push_str("NULL"),
                    }
                    piece.push_str(" |");
                }
                piece.push('\n');
            },
            |piece| out.write_all(piece.as_bytes()),
        )
    }

    pub fn markdown(&self) -> String {
        let mut out = Vec::new();
        self.write_markdown(&mut out)
            .expect("writing to memory cannot fail");
        String::from_utf8(out).expect("cells are UTF-8")
    }
}

// Quoting a CSV field does not stop spreadsheet formula interpretation. Reject
// ambiguous text rather than silently changing values used in data round trips.
fn is_spreadsheet_formula(text: &str) -> bool {
    // Most cells start with a letter or a digit.
    if text
        .as_bytes()
        .first()
        .is_none_or(u8::is_ascii_alphanumeric)
    {
        return false;
    }
    let text = text.trim_start_matches(|c: char| {
        c.is_whitespace() || c.is_control() || matches!(c, '\u{feff}' | '\u{200b}')
    });
    if text.starts_with(['+', '-'])
        && text
            .bytes()
            .all(|c| c.is_ascii_digit() || b".+-eE".contains(&c))
        && text.parse::<f64>().is_ok()
    {
        return false;
    }
    text.starts_with(['=', '+', '-', '@', '＝', '＋', '－', '＠'])
}

/// One stored row, for reading its cells.
#[derive(Clone, Copy)]
pub(crate) struct StoredRow<'a> {
    segment: &'a Segment,
    nulls: &'a BitSet,
    /// Its first cell in the whole set, for `nulls`.
    first_cell: usize,
    /// Its first cell in the Segment's `ends`.
    first_end: usize,
}

impl<'a> StoredRow<'a> {
    pub(crate) fn text(&self, column: usize) -> Option<&'a str> {
        if self.nulls.get(self.first_cell + column) {
            return None;
        }
        Some(self.segment.cell(self.first_end + column))
    }
}

impl Segment {
    fn cell(&self, index: usize) -> &str {
        &self.text[self.start(index)..self.ends[index] as usize]
    }

    fn start(&self, index: usize) -> usize {
        match index {
            0 => 0,
            _ => self.ends[index - 1] as usize,
        }
    }

    /// The stored rows here, by number in the whole set, with a cell whose
    /// text contains `needle`, already folded. NULL cells are not looked at.
    fn matching_rows(&self, width: usize, needle: &str) -> Vec<usize> {
        let mut found = Vec::new();
        // Only these two other characters lowercase to ASCII ones (to `k` and
        // `i` with a dot), so an ASCII needle is otherwise found by its bytes.
        let bytes_suffice = needle.is_ascii()
            && !(needle.contains('k')
                && memchr::memmem::find(self.text.as_bytes(), "\u{212a}".as_bytes()).is_some())
            && !(needle.contains('i')
                && memchr::memmem::find(self.text.as_bytes(), "\u{130}".as_bytes()).is_some());
        if !bytes_suffice {
            for row in 0..self.rows {
                let mut cells = row * width..(row + 1) * width;
                if cells.any(|index| contains_folded(self.cell(index), needle)) {
                    found.push(self.first_row + row);
                }
            }
            return found;
        }
        // The buffer holds every cell back to back: search it whole, and see
        // which cell a match is in only when there is one.
        let text = self.text.as_bytes();
        let mut from = 0;
        while let Some(at) = find_ignore_ascii_case(text, needle.as_bytes(), from) {
            let cell = self.ends.partition_point(|&end| end as usize <= at);
            // A match across two cells is none.
            if at + needle.len() > self.ends[cell] as usize {
                from = at + 1;
                continue;
            }
            let row = cell / width;
            found.push(self.first_row + row);
            from = self.ends[(row + 1) * width - 1] as usize;
        }
        found
    }
}

/// The first place at or after `from` where `text` has `needle`, which is
/// lowercase ASCII, in any case.
fn find_ignore_ascii_case(text: &[u8], needle: &[u8], from: usize) -> Option<usize> {
    // Look for the needle's least common byte, so few places need a check.
    let rarity = |byte: u8| {
        COMMON_BYTES
            .iter()
            .position(|&common| common == byte)
            .unwrap_or(COMMON_BYTES.len())
    };
    let (offset, &rare) = needle
        .iter()
        .enumerate()
        .max_by_key(|(_, byte)| rarity(**byte))?;
    let last = text.len().checked_sub(needle.len())?;
    // Where the rare byte of a match can be.
    let end = last + offset + 1;
    let mut at = from + offset;
    while at < end {
        at += memchr::memchr2(rare, rare.to_ascii_uppercase(), &text[at..end])?;
        let start = at - offset;
        if text[start..start + needle.len()].eq_ignore_ascii_case(needle) {
            return Some(start);
        }
        at += 1;
    }
    None
}

/// The bytes most frequent in results, most frequent first.
const COMMON_BYTES: &[u8] = b" 0123456789eaoinrtslcdum.-:p";

/// Whether `text` contains `needle`, which is already folded, in any case.
fn contains_folded(text: &str, needle: &str) -> bool {
    match (text.is_ascii(), needle.is_ascii()) {
        (true, true) => find_ignore_ascii_case(text.as_bytes(), needle.as_bytes(), 0).is_some(),
        // Lowercasing ASCII text gives ASCII text.
        (true, false) => false,
        (false, _) => text.contains(needle) || fold_case(text).contains(needle),
    }
}

/// The first eight bytes of a folded text as a number that compares as they
/// do; shorter text is filled with zeros, which no byte comes before.
fn sort_prefix(folded: &str) -> u64 {
    let mut prefix = [0; 8];
    for (to, from) in prefix.iter_mut().zip(folded.bytes()) {
        *to = from.to_ascii_lowercase();
    }
    u64::from_be_bytes(prefix)
}

/// The text a sort compares, case-insensitive like the default SQL Server
/// collations: each character lowercased on its own (`char::to_lowercase`,
/// with no word-final sigma rule). Ties then fall back to exact order, so the
/// result is stable. Text with nothing to lowercase is borrowed.
fn fold_case(text: &str) -> Cow<'_, str> {
    if text.is_ascii() {
        return match text.bytes().any(|byte| byte.is_ascii_uppercase()) {
            true => Cow::Owned(text.to_ascii_lowercase()),
            false => Cow::Borrowed(text),
        };
    }
    let unchanged = text.chars().all(|c| {
        let mut lower = c.to_lowercase();
        lower.next() == Some(c) && lower.next().is_none()
    });
    match unchanged {
        true => Cow::Borrowed(text),
        false => Cow::Owned(text.chars().flat_map(char::to_lowercase).collect()),
    }
}

/// A display order from `ResultSet::sorted`, for `ResultSet::apply`.
#[derive(Debug)]
pub struct SortOrder {
    set: u64,
    order: Option<Vec<u32>>,
}

/// A number as the grid shows it (`-12.3400`), compared exactly.
#[derive(Debug, PartialEq, Eq)]
struct Decimal<'a> {
    negative: bool,
    /// Without leading zeros.
    integer: &'a str,
    /// Without trailing zeros.
    fraction: &'a str,
}

impl<'a> Decimal<'a> {
    fn parse(text: &'a str) -> Option<Self> {
        let (negative, digits) = match text.as_bytes().first()? {
            b'-' => (true, &text[1..]),
            b'+' => (false, &text[1..]),
            _ => (false, text),
        };
        let (integer, fraction) = digits.split_once('.').unwrap_or((digits, ""));
        let all_digits = |part: &str| part.bytes().all(|b| b.is_ascii_digit());
        if integer.is_empty() || !all_digits(integer) || !all_digits(fraction) {
            return None;
        }
        let integer = integer.trim_start_matches('0');
        let fraction = fraction.trim_end_matches('0');
        // -0 and 0 are the same number.
        let negative = negative && !(integer.is_empty() && fraction.is_empty());
        Some(Self {
            negative,
            integer,
            fraction,
        })
    }

    fn magnitude(&self, other: &Self) -> Ordering {
        self.integer
            .len()
            .cmp(&other.integer.len())
            .then_with(|| self.integer.cmp(other.integer))
            .then_with(|| self.fraction.cmp(other.fraction))
    }
}

impl Ord for Decimal<'_> {
    fn cmp(&self, other: &Self) -> Ordering {
        match (self.negative, other.negative) {
            (false, false) => self.magnitude(other),
            (true, true) => other.magnitude(self),
            (true, false) => Ordering::Less,
            (false, true) => Ordering::Greater,
        }
    }
}

impl PartialOrd for Decimal<'_> {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

/// The UTC instant of a datetimeoffset as `format` writes it
/// (`2024-01-01 10:00:00.1234567 +02:00`): whole seconds from a fixed epoch
/// and the fraction digits, which share one scale within a column.
fn offset_instant(text: &str) -> Option<(i64, &str)> {
    let (local, offset) = text.rsplit_once(' ')?;
    let (date, time) = local.split_once(' ')?;
    let number = |part: &str| -> Option<i64> {
        (!part.is_empty() && part.bytes().all(|b| b.is_ascii_digit())).then(|| part.parse().ok())?
    };
    let sign = match offset.as_bytes().first()? {
        b'+' => 1,
        b'-' => -1,
        _ => return None,
    };
    let (offset_hours, offset_minutes) = offset[1..].split_once(':')?;
    let offset = sign * (number(offset_hours)? * 60 + number(offset_minutes)?);
    let mut date = date.split('-');
    let (year, month, day) = (
        number(date.next()?)?,
        number(date.next()?)?,
        number(date.next()?)?,
    );
    if date.next().is_some() || !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    let (clock, fraction) = time.split_once('.').unwrap_or((time, ""));
    if !fraction.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let mut clock = clock.split(':');
    let (hours, minutes, seconds) = (
        number(clock.next()?)?,
        number(clock.next()?)?,
        number(clock.next()?)?,
    );
    if clock.next().is_some() {
        return None;
    }
    // Days from civil (Howard Hinnant), counted from 0000-03-01.
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = (month + 9) % 12;
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe;
    let local = days * 86_400 + hours * 3_600 + minutes * 60 + seconds;
    Some((local - offset * 60, fraction))
}

/// Rows decoded straight from the wire into display text, with no
/// `ColumnValues` row or `String` per cell, then added to a `ResultSet` a
/// batch at a time with `ResultSet::append`, under one lock.
#[derive(Debug)]
pub struct RowChunk {
    width: usize,
    max_cell_bytes: usize,
    text: String,
    /// End offset in `text` of each cell, row-major, as in `ResultSet`.
    ends: Vec<u64>,
    /// Indexes of the NULL and the clipped cells in this chunk.
    nulls: Vec<u32>,
    clipped: Vec<u32>,
    /// Cells of the row being decoded.
    row_cells: usize,
    rows: usize,
    /// Lengths of `text`, `ends`, `nulls` and `clipped` at the last complete row.
    complete: (usize, usize, usize, usize),
}

impl RowChunk {
    pub fn new(width: usize, max_cell_bytes: usize) -> Self {
        Self {
            width,
            max_cell_bytes,
            text: String::new(),
            ends: Vec::new(),
            nulls: Vec::new(),
            clipped: Vec::new(),
            row_cells: 0,
            rows: 0,
            complete: (0, 0, 0, 0),
        }
    }

    /// Complete rows waiting to be appended.
    pub fn rows(&self) -> usize {
        self.rows
    }

    /// Drops the cells of a row the driver did not finish (an error or a
    /// cancel mid-row), so only complete rows are appended.
    pub fn discard_partial_row(&mut self) {
        let (text, cells, nulls, clipped) = self.complete;
        self.text.truncate(text);
        self.ends.truncate(cells);
        self.nulls.truncate(nulls);
        self.clipped.truncate(clipped);
        self.row_cells = 0;
    }

    fn clear(&mut self) {
        self.text.clear();
        self.ends.clear();
        self.nulls.clear();
        self.clipped.clear();
        self.row_cells = 0;
        self.rows = 0;
        self.complete = (0, 0, 0, 0);
    }

    /// Writes one cell's text with `write`, clipped as `ResultSet::push_row`
    /// clips it. Values past the column count are ignored, as there.
    fn cell(&mut self, write: impl FnOnce(&mut String)) {
        if self.row_cells >= self.width {
            return;
        }
        let index = self.ends.len() as u32;
        let start = self.text.len();
        write(&mut self.text);
        if self.text.len() - start > self.max_cell_bytes {
            let mut cut = start + self.max_cell_bytes;
            while !self.text.is_char_boundary(cut) {
                cut -= 1;
            }
            self.text.truncate(cut);
            self.clipped.push(index);
        }
        self.ends.push(self.text.len() as u64);
        self.row_cells += 1;
    }

    /// Fixed-size and rarer values go through `write_value`, so each type is
    /// formatted in one place.
    fn value(&mut self, value: ColumnValues) {
        self.cell(|out| {
            let _ = write_value(&value, out);
        });
    }
}

impl RowWriter for RowChunk {
    fn write_null(&mut self, _col: usize) {
        if self.row_cells >= self.width {
            return;
        }
        self.nulls.push(self.ends.len() as u32);
        self.ends.push(self.text.len() as u64);
        self.row_cells += 1;
    }
    fn write_bool(&mut self, _col: usize, val: bool) {
        self.value(ColumnValues::Bit(val));
    }
    fn write_u8(&mut self, _col: usize, val: u8) {
        self.value(ColumnValues::TinyInt(val));
    }
    fn write_i16(&mut self, _col: usize, val: i16) {
        self.value(ColumnValues::SmallInt(val));
    }
    fn write_i32(&mut self, _col: usize, val: i32) {
        self.value(ColumnValues::Int(val));
    }
    fn write_i64(&mut self, _col: usize, val: i64) {
        self.value(ColumnValues::BigInt(val));
    }
    fn write_f32(&mut self, _col: usize, val: f32) {
        self.value(ColumnValues::Real(val));
    }
    fn write_f64(&mut self, _col: usize, val: f64) {
        self.value(ColumnValues::Float(val));
    }
    fn write_string(&mut self, _col: usize, bytes: Cow<'_, [u8]>, encoding_type: EncodingType) {
        self.cell(|out| write_text(&bytes, encoding_type, out));
    }
    fn write_bytes(&mut self, _col: usize, bytes: Cow<'_, [u8]>) {
        self.cell(|out| write_hex(&bytes, out));
    }
    fn write_decimal(&mut self, _col: usize, val: DecimalParts) {
        self.value(ColumnValues::Decimal(val));
    }
    fn write_numeric(&mut self, _col: usize, val: DecimalParts) {
        self.value(ColumnValues::Numeric(val));
    }
    fn write_date(&mut self, _col: usize, val: SqlDate) {
        self.value(ColumnValues::Date(val));
    }
    fn write_time(&mut self, _col: usize, val: SqlTime) {
        self.value(ColumnValues::Time(val));
    }
    fn write_datetime(&mut self, _col: usize, val: SqlDateTime) {
        self.value(ColumnValues::DateTime(val));
    }
    fn write_smalldatetime(&mut self, _col: usize, val: SqlSmallDateTime) {
        self.value(ColumnValues::SmallDateTime(val));
    }
    fn write_datetime2(&mut self, _col: usize, val: SqlDateTime2) {
        self.value(ColumnValues::DateTime2(val));
    }
    fn write_datetimeoffset(&mut self, _col: usize, val: SqlDateTimeOffset) {
        self.value(ColumnValues::DateTimeOffset(val));
    }
    fn write_money(&mut self, _col: usize, val: SqlMoney) {
        self.value(ColumnValues::Money(val));
    }
    fn write_smallmoney(&mut self, _col: usize, val: SqlSmallMoney) {
        self.value(ColumnValues::SmallMoney(val));
    }
    fn write_uuid(&mut self, _col: usize, val: Uuid) {
        self.value(ColumnValues::Uuid(val));
    }
    fn write_xml(&mut self, _col: usize, val: SqlXml) {
        self.value(ColumnValues::Xml(val));
    }
    fn write_json(&mut self, _col: usize, val: SqlJson) {
        self.value(ColumnValues::Json(val));
    }
    fn write_vector(&mut self, _col: usize, val: SqlVector) {
        self.value(ColumnValues::Vector(val));
    }
    fn end_row(&mut self) {
        // A row the driver sent short still fills every column.
        while self.row_cells < self.width {
            self.write_null(self.row_cells);
        }
        self.row_cells = 0;
        self.rows += 1;
        self.complete = (
            self.text.len(),
            self.ends.len(),
            self.nulls.len(),
            self.clipped.len(),
        );
    }
}

fn markdown_cell(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    push_markdown_cell(text, &mut out);
    out
}

fn push_markdown_cell(text: &str, out: &mut String) {
    // Most cells have nothing to escape.
    if !text
        .bytes()
        .any(|byte| matches!(byte, b'|' | b'\\' | b'\r' | b'\n'))
    {
        out.push_str(text);
        return;
    }
    let mut backslashes = 0usize;
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\\' {
            backslashes += 1;
            continue;
        }
        if c == '|' {
            // Double every backslash immediately before `|` so `\|` becomes
            // `\\\|` instead of `\\|` (which leaves `|` unescaped in GFM).
            for _ in 0..backslashes * 2 {
                out.push('\\');
            }
            backslashes = 0;
            out.push_str(r"\|");
            continue;
        }
        for _ in 0..backslashes {
            out.push('\\');
        }
        backslashes = 0;
        match c {
            '\r' => {
                if chars.peek() == Some(&'\n') {
                    chars.next();
                }
                out.push_str("<br>");
            }
            '\n' => out.push_str("<br>"),
            other => out.push(other),
        }
    }
    for _ in 0..backslashes {
        out.push('\\');
    }
}

#[derive(Debug, Default)]
struct BitSet(Vec<u64>);

impl BitSet {
    fn set(&mut self, index: usize) {
        let word = index / 64;
        if self.0.len() <= word {
            self.0.resize(word + 1, 0);
        }
        self.0[word] |= 1 << (index % 64);
    }

    /// The indexes set, in order.
    fn iter(&self) -> impl Iterator<Item = usize> + '_ {
        self.0.iter().enumerate().flat_map(|(at, &word)| {
            let mut left = word;
            std::iter::from_fn(move || {
                let bit = left.trailing_zeros() as usize;
                left &= left.checked_sub(1)?;
                Some(at * 64 + bit)
            })
        })
    }

    fn get(&self, index: usize) -> bool {
        self.0
            .get(index / 64)
            .is_some_and(|word| word & (1 << (index % 64)) != 0)
    }
}

#[cfg(test)]
#[expect(
    clippy::single_range_in_vec_init,
    reason = "a selection is a list of ranges, often of one"
)]
mod tests {
    use mssql_tds::datatypes::sql_string::SqlString;
    use proptest::collection::vec;
    use proptest::option;
    use proptest::prelude::*;
    use proptest::sample::select;

    use super::*;

    #[test]
    fn a_reader_of_one_result_set_does_not_hold_up_the_others() {
        let results = SharedResults::default();
        let column = || {
            vec![ResultColumn {
                name: "A".into(),
                kind: ColumnKind::Text,
            }]
        };
        let first = results.push(ResultSet::new(column()));
        let exporting = first.read().expect("lock poisoned");
        // The Execution goes on meanwhile: another Result Set, and its rows.
        let second = results.push(ResultSet::new(column()));
        let mut streaming = second.try_write().expect("only the first is being read");
        streaming.push_row(&[ColumnValues::Int(1)], 100);
        drop(streaming);
        assert_eq!(results.len(), 2);
        // A new Execution's clear leaves the reader on its own rows.
        results.clear();
        assert!(results.is_empty() && results.get(0).is_none());
        assert_eq!(exporting.columns().len(), 1);
    }

    fn set() -> ResultSet {
        let mut set = ResultSet::new(vec![
            ResultColumn {
                name: "Id".into(),
                kind: ColumnKind::Number,
            },
            ResultColumn {
                name: "Name".into(),
                kind: ColumnKind::Text,
            },
        ]);
        for (id, name) in [
            (1, Some("Rossi")),
            (2, None),
            (3, Some("Bianchi, \"Gino\"")),
        ] {
            let name = name.map_or(ColumnValues::Null, |n| {
                ColumnValues::String(SqlString::from_utf8_string(n.into()))
            });
            set.push_row(&[ColumnValues::Int(id), name], 100);
        }
        set
    }

    /// Rows over several Segments with the texts that are easy to get wrong:
    /// NULL, empty, quotes, letters whose lowercase is another length or ASCII.
    fn awkward(rows: usize) -> ResultSet {
        const TEXTS: [&str; 20] = [
            "",
            "null",
            "NULL",
            "Rossi",
            "ROSSI",
            "rossi",
            "Forlì",
            "FORLÌ",
            "\u{212a}elvin",
            "\u{130}zmir",
            "Straße",
            "ΣΑΣ",
            "a|b\\|c\\",
            "one\r\ntwo\nthree\r",
            "say \"hi\"",
            "\\N",
            "customer 0001",
            "Customer 0002",
            "日本語",
            "x\0y",
        ];
        let kinds = [
            ColumnKind::Number,
            ColumnKind::Text,
            ColumnKind::Text,
            ColumnKind::Date,
        ];
        let mut set = ResultSet::new(
            kinds
                .iter()
                .map(|&kind| ResultColumn {
                    name: "Col|umn".into(),
                    kind,
                })
                .collect(),
        );
        let text = |value: &str| ColumnValues::String(SqlString::from_utf8_string(value.into()));
        let mut seed = 0x9e37_79b9_7f4a_7c15u64;
        for row in 0..rows {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            let pick = |shift: u32| TEXTS[(seed >> shift) as usize % TEXTS.len()];
            let null = |shift: u32, value| {
                if (seed >> shift).is_multiple_of(9) {
                    ColumnValues::Null
                } else {
                    value
                }
            };
            set.push_row(
                &[
                    null(3, ColumnValues::Int((seed % 500) as i32 - 250)),
                    null(11, text(pick(17))),
                    text(&format!("{} {}", pick(29), row % 700)),
                    null(
                        23,
                        text(&format!("2024-{:02}-{:02}", seed % 12 + 1, seed % 28 + 1)),
                    ),
                ],
                1000,
            );
        }
        // One cell only, far from both ends.
        if rows > 10_000 {
            set.push_row(
                &[
                    ColumnValues::Null,
                    text("a Needle once"),
                    text(""),
                    ColumnValues::Null,
                ],
                1000,
            );
            for _ in 0..3000 {
                set.push_row(
                    &[
                        ColumnValues::Int(1),
                        text("nee"),
                        text("dle"),
                        ColumnValues::Null,
                    ],
                    1000,
                );
            }
        }
        set
    }

    #[test]
    fn finds_the_same_cell_as_reading_every_one_in_order() {
        let mut set = awkward(20_000);
        let last = set.row_count() - 1;
        for by in [None, Some((1, SortDirection::Descending))] {
            set.sort(by);
            for query in [
                "needle",
                "NEEDLE",
                "nul",
                "NULL",
                "k",
                "kelvin",
                "\u{212a}",
                "i",
                "izmir",
                "\u{130}z",
                "i\u{307}",
                "forlì",
                "LÌ",
                "ß",
                "σας",
                "σασ",
                "日本",
                "\"",
                "\0",
                "customer 0002 69",
                "-250",
                "neednee",
                "absent",
            ] {
                let width = set.columns.len();
                let folded = fold_case(query);
                let hits: Vec<usize> = (0..set.rows * width)
                    .filter(|index| {
                        let text = set
                            .cell_text(set.stored(index / width), index % width)
                            .unwrap_or("NULL");
                        text.contains(folded.as_ref()) || fold_case(text).contains(folded.as_ref())
                    })
                    .collect();
                for after in [
                    None,
                    Some([0, 0]),
                    Some([1, 5000]),
                    Some([3, 12_345]),
                    Some([2, last]),
                    Some([3, last]),
                ] {
                    let at = after.map(|[column, row]| row * width + column);
                    let next = hits
                        .iter()
                        .find(|&&hit| at.is_none_or(|at| hit > at))
                        .or(hits.first());
                    let previous = hits
                        .iter()
                        .rfind(|&&hit| at.is_none_or(|at| hit < at))
                        .or(hits.last());
                    for (direction, expected) in [
                        (SearchDirection::Forwards, next),
                        (SearchDirection::Backwards, previous),
                    ] {
                        assert_eq!(
                            set.find_cell(query, after, direction),
                            expected.map(|hit| [hit % width, hit / width]),
                            "{query:?} after {after:?}, {direction:?}, sorted: {by:?}",
                        );
                    }
                }
            }
        }
    }

    #[test]
    fn only_two_other_characters_lowercase_to_ascii() {
        let found: Vec<char> = ('\u{80}'..=char::MAX)
            .filter(|c| c.to_lowercase().any(|l| l.is_ascii()))
            .collect();
        assert_eq!(found, ['\u{130}', '\u{212a}']);
    }

    #[test]
    fn sorts_as_a_stable_sort_of_the_folded_text() {
        let mut set = awkward(20_000);
        for column in 1..4 {
            for direction in [SortDirection::Ascending, SortDirection::Descending] {
                let mut expected: Vec<usize> = (0..set.row_count()).collect();
                expected.sort_by(|&a, &b| {
                    match (set.cell_text(a, column), set.cell_text(b, column)) {
                        (Some(a), Some(b)) => {
                            let ordering = fold_case(a).cmp(&fold_case(b)).then_with(|| a.cmp(b));
                            if direction == SortDirection::Ascending {
                                ordering
                            } else {
                                ordering.reverse()
                            }
                        }
                        (a, b) => a.is_none().cmp(&b.is_none()),
                    }
                });
                set.sort(Some((column, direction)));
                let shown: Vec<usize> = (0..set.row_count()).map(|row| set.stored(row)).collect();
                assert!(shown == expected, "column {column}, {direction:?}");
            }
        }
    }

    #[test]
    fn copies_and_exports_every_row_once_and_in_order() {
        let mut set = awkward(20_000);
        set.sort(Some((2, SortDirection::Ascending)));
        let cells = |row: usize, null: &str, change: fn(&str) -> String| -> Vec<String> {
            (0..4)
                .map(|column| {
                    set.cell_text(set.stored(row), column)
                        .map_or(null.into(), change)
                })
                .collect()
        };
        let ranges = [0..3, 9_000..21_500, usize::MAX - 1..usize::MAX];
        let rows = || (0..3).chain(9_000..21_500);

        let text: String = rows()
            .map(|row| cells(row, "NULL", str::to_string).join("\t") + "\r\n")
            .collect();
        assert!(set.selection(&ranges, &[0..9]).copy_text(Headers::Omitted) == text);

        let markdown: String = rows()
            .map(|row| format!("| {} |\n", cells(row, "NULL", markdown_cell).join(" | ")))
            .collect();
        let copied = set.selection(&ranges, &[0..9]).markdown();
        assert!(copied.splitn(3, '\n').nth(2) == Some(&markdown));

        let mut out = Vec::new();
        set.write_csv(&mut out).unwrap();
        let quote = |text: &str| {
            let escape = if text.starts_with('\\') { "\\" } else { "" };
            format!("\"{escape}{}\"", text.replace('"', "\"\""))
        };
        let csv: String = (0..set.row_count())
            .map(|row| cells(row, "\"\\N\"", quote).join(",") + "\r\n")
            .collect();
        let header = "\u{feff}\"Col|umn\",\"Col|umn\",\"Col|umn\",\"Col|umn\"\r\n";
        assert!(String::from_utf8(out).unwrap() == format!("{header}{csv}"));
    }

    #[test]
    fn stores_rows_and_nulls() {
        let set = set();
        assert_eq!(set.row_count(), 3);
        assert_eq!(set.cell(0, 1).unwrap().text.as_deref(), Some("Rossi"));
        assert_eq!(set.cell(1, 1).unwrap().text, None);
        assert_eq!(set.cell(2, 0).unwrap().text.as_deref(), Some("3"));
        assert_eq!(set.cell(3, 0), None);
    }

    #[test]
    fn csv_preserves_nulls_quotes_and_display_order() {
        let mut data = set();
        data.sort(Some((0, SortDirection::Descending)));
        let mut out = Vec::new();
        data.write_csv(&mut out).unwrap();
        assert_eq!(&out[..3], &[0xef, 0xbb, 0xbf]);
        let text = String::from_utf8(out).unwrap();
        assert!(text.contains(r#""2","\N""#));
        assert!(text.contains(r#"Bianchi, ""Gino"""#));
        assert!(text.lines().nth(1).unwrap().starts_with(r#""3""#));
    }

    #[test]
    fn csv_rejects_formula_cells_and_headers_without_changing_data() {
        for text in [
            "=1+1",
            "+SUM(A1)",
            "-1+2",
            "@SUM(A1)",
            " \t\r\n=1+1",
            "\u{feff}=1",
            "\u{200b}=1",
            "＝1+1",
            "＋SUM(A1)",
            "－1+2",
            "＠SUM(A1)",
        ] {
            let mut data = ResultSet::new(vec![ResultColumn {
                name: "Value".into(),
                kind: ColumnKind::Text,
            }]);
            data.push_row(
                &[ColumnValues::String(SqlString::from_utf8_string(
                    text.into(),
                ))],
                1024,
            );
            let error = data.write_csv(&mut Vec::new()).unwrap_err();
            assert_eq!(error.kind(), io::ErrorKind::InvalidData);
            assert!(error.to_string().contains(".xlsx"));
            assert_eq!(data.cell(0, 0).unwrap().text.as_deref(), Some(text));
            data.columns[0].name = text.into();
            let mut header_only = ResultSet::new(data.columns.clone());
            assert!(header_only.write_csv(&mut Vec::new()).is_err());
            // A clean header with no rows must still be a valid export.
            header_only.columns[0].name = "Value".into();
            assert!(header_only.write_csv(&mut Vec::new()).is_ok());
        }
    }

    #[test]
    fn csv_preserves_signed_numeric_literals_and_ordinary_text() {
        for text in [
            "-123",
            "+123",
            "-12.50",
            "+1.2e-3",
            "-.5",
            "-1e999",
            "text=1",
            "a,b",
            "a\"b",
            "",
            "line one\nline two",
        ] {
            let mut data = ResultSet::new(vec![ResultColumn {
                name: "Value".into(),
                kind: ColumnKind::Text,
            }]);
            data.push_row(
                &[ColumnValues::String(SqlString::from_utf8_string(
                    text.into(),
                ))],
                1024,
            );
            let mut out = Vec::new();
            data.write_csv(&mut out).unwrap();
            assert!(
                String::from_utf8(out)
                    .unwrap()
                    .contains(&format!("\"{}\"", text.replace('"', "\"\"")))
            );
        }
    }

    #[test]
    fn lossy_results_cannot_be_exported_as_complete_data() {
        let mut data = set();
        data.push_row(
            &[
                ColumnValues::Int(4),
                ColumnValues::String(SqlString::from_utf8_string("clipped".into())),
            ],
            2,
        );
        let mut out = Vec::new();
        assert!(data.write_csv(&mut out).is_err());
        assert!(out.is_empty());
    }

    #[test]
    fn csv_formula_error_in_later_row_writes_no_partial_output() {
        let mut data = set();
        data.push_row(
            &[
                ColumnValues::Int(4),
                ColumnValues::String(SqlString::from_utf8_string("=1+1".into())),
            ],
            100,
        );
        let mut out = Vec::new();
        let error = data.write_csv(&mut out).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::InvalidData);
        assert!(
            out.is_empty(),
            "wrote partial bytes: {:?}",
            String::from_utf8_lossy(&out)
        );
    }

    #[test]
    fn window_saturates_on_overflow() {
        let data = set();
        let window = data.window(1, usize::MAX, 10);
        let rows = u32::from_le_bytes(window[0..4].try_into().unwrap());
        assert_eq!(rows, 2);
        let empty = data.window(usize::MAX, 10, 10);
        let empty_rows = u32::from_le_bytes(empty[0..4].try_into().unwrap());
        assert_eq!(empty_rows, 0);
    }

    #[test]
    fn markdown_escapes_backslashes_before_pipes() {
        assert_eq!(markdown_cell(r"a\|b"), r"a\\\|b");
        assert_eq!(markdown_cell(r"a\\|b"), r"a\\\\\|b");
        assert_eq!(markdown_cell(r"C:\Users\name"), r"C:\Users\name");
    }

    #[test]
    fn clips_long_values_on_a_char_boundary() {
        let mut set = ResultSet::new(vec![ResultColumn {
            name: "x".into(),
            kind: ColumnKind::Text,
        }]);
        set.push_row(
            &[ColumnValues::String(SqlString::from_utf8_string(
                "àààà".into(),
            ))],
            5,
        );
        let cell = set.cell(0, 0).unwrap();
        assert_eq!(cell.text.as_deref(), Some("àà"));
        assert!(cell.clipped);
    }

    #[test]
    fn window_encodes_kinds_and_previews() {
        let window = set().window(1, 10, 3);
        let u32_at = |at: usize| u32::from_le_bytes(window[at..at + 4].try_into().unwrap());
        assert_eq!((u32_at(0), u32_at(4)), (2, 2));
        // Row 1: "2", NULL.
        assert_eq!((window[8], u32_at(9), window[13]), (0, 1, b'2'));
        assert_eq!((window[14], u32_at(15)), (1, 0));
        // Row 2: "3", then "Bianchi…" cut to 3 chars.
        assert_eq!(window[19..25], [0, 1, 0, 0, 0, b'3']);
        assert_eq!((window[25], u32_at(26)), (2, 3));
        assert_eq!(&window[30..33], b"Bia");
    }

    #[test]
    fn copies_like_ssms() {
        assert_eq!(
            set().copy_text(0..2, 0..2, Headers::Included),
            "Id\tName\r\n1\tRossi\r\n2\tNULL\r\n"
        );
        assert_eq!(
            set().copy_text(2..9, 1..2, Headers::Omitted),
            "Bianchi, \"Gino\"\r\n"
        );
    }

    #[test]
    fn copies_only_selected_rows_and_columns_in_display_order() {
        let mut data = ResultSet::new(
            ["A", "B", "C"]
                .into_iter()
                .map(|name| ResultColumn {
                    name: name.into(),
                    kind: ColumnKind::Number,
                })
                .collect(),
        );
        for row in 0..3 {
            data.push_row(
                &[
                    ColumnValues::Int(row * 3 + 1),
                    ColumnValues::Int(row * 3 + 2),
                    ColumnValues::Int(row * 3 + 3),
                ],
                100,
            );
        }
        let selected = data.selection(&[0..1, 2..3], &[0..1, 2..3]);
        assert_eq!((selected.row_count(), selected.column_count()), (2, 2));
        assert_eq!(selected.copy_text(Headers::Omitted), "1\t3\r\n7\t9\r\n");
        assert_eq!(
            selected.copy_text(Headers::Included),
            "A\tC\r\n1\t3\r\n7\t9\r\n"
        );
        assert_eq!(
            selected.markdown(),
            "| A | C |\n|---|---|\n| 1 | 3 |\n| 7 | 9 |\n"
        );

        data.sort(Some((0, SortDirection::Descending)));
        assert_eq!(
            data.selection(&[0..1, 2..3], &[0..1, 2..3])
                .copy_text(Headers::Omitted),
            "7\t9\r\n1\t3\r\n"
        );
    }

    #[test]
    fn copy_selections_merge_duplicates_and_ignore_invalid_ranges() {
        let data = set();
        let reversed = Range { start: 2, end: 1 };
        let selected = data.selection(&[2..99, 0..1, 0..1, reversed, 9..10], &[1..99, 0..1, 1..2]);
        assert_eq!((selected.row_count(), selected.column_count()), (2, 2));
        assert_eq!(
            selected.copy_text(Headers::Included),
            "Id\tName\r\n1\tRossi\r\n3\tBianchi, \"Gino\"\r\n"
        );
        assert_eq!(data.selection(&[], &[0..2]).copy_text(Headers::Omitted), "");
        assert_eq!(
            data.selection(&[0..3], &[]).copy_text(Headers::Included),
            ""
        );
        assert_eq!(data.selection(&[0..3], &[]).markdown(), "");
    }

    fn sorted_numbers(values: &[&str], direction: SortDirection) -> Vec<String> {
        let mut data = ResultSet::new(vec![ResultColumn {
            name: "N".into(),
            kind: ColumnKind::Number,
        }]);
        for value in values {
            data.push_row(
                &[ColumnValues::String(SqlString::from_utf8_string(
                    (*value).into(),
                ))],
                100,
            );
        }
        data.sort(Some((0, direction)));
        (0..values.len())
            .map(|row| {
                data.copy_text(row..row + 1, 0..1, Headers::Omitted)
                    .trim_end()
                    .to_string()
            })
            .collect()
    }

    #[test]
    fn large_and_precise_numbers_sort_exactly() {
        assert_eq!(
            sorted_numbers(
                &[
                    "1234567890123456790",
                    "1234567890123456789",
                    "1234567890123456788"
                ],
                SortDirection::Ascending
            ),
            [
                "1234567890123456788",
                "1234567890123456789",
                "1234567890123456790"
            ]
        );
        assert_eq!(
            sorted_numbers(
                &[
                    "0.10000000000000000000000000000000000002",
                    "0.1",
                    "-0.5",
                    "-12",
                    "0",
                    "-0.00",
                    "007.50"
                ],
                SortDirection::Ascending
            ),
            [
                "-12",
                "-0.5",
                "0",
                "-0.00",
                "0.1",
                "0.10000000000000000000000000000000000002",
                "007.50"
            ]
        );
        assert_eq!(
            sorted_numbers(&["2", "10", "-3"], SortDirection::Descending),
            ["10", "2", "-3"]
        );
    }

    #[test]
    fn datetimeoffset_sorts_by_instant() {
        let mut data = ResultSet::new(vec![ResultColumn {
            name: "At".into(),
            kind: ColumnKind::Date,
        }]);
        for value in [
            "2024-01-01 09:00:00.0000000 +00:00",
            "2024-01-01 10:00:00.0000000 +02:00",
            "2023-12-31 23:30:00.5000000 -09:00",
            "2024-01-01 08:00:00.1000000 +00:00",
        ] {
            data.push_row(
                &[ColumnValues::String(SqlString::from_utf8_string(
                    value.into(),
                ))],
                100,
            );
        }
        data.sort(Some((0, SortDirection::Ascending)));
        assert_eq!(
            data.copy_text(0..4, 0..1, Headers::Omitted),
            "2024-01-01 10:00:00.0000000 +02:00\r\n2024-01-01 08:00:00.1000000 +00:00\r\n2023-12-31 23:30:00.5000000 -09:00\r\n2024-01-01 09:00:00.0000000 +00:00\r\n"
        );
        assert_eq!(offset_instant("2024-01-01 10:00:00"), None);
        let instant = |text| offset_instant(text).unwrap().0;
        assert_eq!(
            instant("2024-03-01 00:00:00 +00:00") - instant("2024-02-28 00:00:00 +00:00"),
            2 * 86_400
        );
        assert_eq!(
            instant("2024-01-01 01:30:00 +01:30"),
            instant("2024-01-01 00:00:00 +00:00")
        );
    }

    #[test]
    fn markdown_is_compact_and_escaped() {
        let mut set = set();
        set.push_row(
            &[
                ColumnValues::Int(4),
                ColumnValues::String(SqlString::from_utf8_string("a|b\r\nc".into())),
            ],
            100,
        );
        assert_eq!(
            set.markdown(0..9, 0..2),
            concat!(
                "| Id | Name |\n",
                "|---|---|\n",
                "| 1 | Rossi |\n",
                "| 2 | NULL |\n",
                "| 3 | Bianchi, \"Gino\" |\n",
                "| 4 | a\\|b<br>c |\n",
            )
        );
        assert_eq!(set.markdown(0..1, 1..2), "| Name |\n|---|\n| Rossi |\n");
    }
    #[test]
    fn finds_cells_in_display_order_and_wraps_in_both_directions() {
        let mut set = set();
        set.push_row(
            &[
                ColumnValues::Int(4),
                ColumnValues::String(SqlString::from_utf8_string("CAFÉ Rossi".into())),
            ],
            100,
        );
        assert_eq!(
            set.find_cell("rossi", None, SearchDirection::Forwards),
            Some([1, 0])
        );
        assert_eq!(
            set.find_cell("Rossi", Some([1, 0]), SearchDirection::Backwards),
            Some([1, 3])
        );
        assert_eq!(
            set.find_cell("Rossi", Some([1, 3]), SearchDirection::Forwards),
            Some([1, 0])
        );
        assert_eq!(
            set.find_cell("null", None, SearchDirection::Forwards),
            Some([1, 1])
        );
        assert_eq!(
            set.find_cell("absent", None, SearchDirection::Forwards),
            None
        );
        assert_eq!(set.find_cell("", None, SearchDirection::Forwards), None);
        set.sort(Some((0, SortDirection::Descending)));
        assert_eq!(
            set.find_cell("café", None, SearchDirection::Forwards),
            Some([1, 0])
        );
    }

    #[test]
    fn sorts_numbers_text_and_nulls_without_moving_the_data() {
        let mut set = set();
        set.push_row(
            &[
                ColumnValues::Int(10),
                ColumnValues::String(SqlString::from_utf8_string("alfa".into())),
            ],
            100,
        );
        let names = |set: &ResultSet| -> Vec<Option<String>> {
            (0..set.row_count())
                .map(|row| set.cell(row, 1).unwrap().text)
                .collect()
        };
        // Numbers as numbers: 10 before 3 when descending, not after 1.
        set.sort(Some((0, SortDirection::Descending)));
        assert_eq!(set.cell(0, 0).unwrap().text.as_deref(), Some("10"));
        assert_eq!(set.cell(3, 0).unwrap().text.as_deref(), Some("1"));
        // Text ignores case; NULL stays last in both directions.
        set.sort(Some((1, SortDirection::Ascending)));
        assert_eq!(
            names(&set),
            [
                Some("alfa".into()),
                Some("Bianchi, \"Gino\"".into()),
                Some("Rossi".into()),
                None
            ]
        );
        set.sort(Some((1, SortDirection::Descending)));
        assert_eq!(names(&set).last(), Some(&None));
        // Copies follow what is shown.
        assert_eq!(set.copy_text(0..1, 1..2, Headers::Omitted), "Rossi\r\n");
        // None goes back to the Server's order.
        set.sort(None);
        assert_eq!(set.cell(0, 1).unwrap().text.as_deref(), Some("Rossi"));
    }

    fn numbers(values: &[Option<&str>]) -> ResultSet {
        let mut set = ResultSet::new(vec![ResultColumn {
            name: "N".into(),
            kind: ColumnKind::Number,
        }]);
        for value in values {
            let value = value.map_or(ColumnValues::Null, |v| {
                ColumnValues::String(SqlString::from_utf8_string(v.into()))
            });
            set.push_row(&[value], 100);
        }
        set
    }

    #[test]
    fn sort_ties_keep_the_server_order_in_both_directions() {
        let mut set = ResultSet::new(vec![
            ResultColumn {
                name: "Key".into(),
                kind: ColumnKind::Text,
            },
            ResultColumn {
                name: "Row".into(),
                kind: ColumnKind::Number,
            },
        ]);
        for (row, key) in ["b", "A", "a", "B", "a"].iter().enumerate() {
            set.push_row(
                &[
                    ColumnValues::String(SqlString::from_utf8_string((*key).into())),
                    ColumnValues::Int(row as i32),
                ],
                100,
            );
        }
        let rows = |set: &ResultSet| -> Vec<String> {
            (0..set.row_count())
                .map(|row| set.cell(row, 1).unwrap().text.unwrap())
                .collect()
        };
        // Case-insensitive, then exact text ("A" < "a"), then the Server's order.
        set.sort(Some((0, SortDirection::Ascending)));
        assert_eq!(rows(&set), ["1", "2", "4", "3", "0"]);
        set.sort(Some((0, SortDirection::Descending)));
        assert_eq!(rows(&set), ["0", "3", "2", "4", "1"]);
    }

    #[test]
    fn numbers_that_do_not_parse_sort_after_the_rest_in_a_total_order() {
        // "1x" against numbers by text and "2" < "10" as numbers would make a
        // cycle; the sort must still give one order.
        let mut set = numbers(&[Some("1x"), Some("10"), None, Some("2"), Some("abc")]);
        set.sort(Some((0, SortDirection::Ascending)));
        let shown: Vec<_> = (0..5).map(|row| set.cell(row, 0).unwrap().text).collect();
        assert_eq!(
            shown,
            [
                Some("2".into()),
                Some("10".into()),
                Some("1x".into()),
                Some("abc".into()),
                None
            ]
        );
    }

    #[test]
    fn rows_across_segments_read_back_whole() {
        let rows = SEGMENT_ROWS * 2 + 300;
        let mut set = numbers(&[]);
        let mut chunk = RowChunk::new(1, 100);
        for row in 0..rows {
            if row % 7 == 0 {
                chunk.write_null(0);
            } else {
                chunk.write_i64(0, row as i64);
            }
            chunk.end_row();
            // Chunks of 256 rows straddle the Segment boundaries.
            if chunk.rows() == 256 {
                set.append(&mut chunk);
            }
        }
        set.append(&mut chunk);
        assert_eq!(set.row_count(), rows);
        assert!(set.segments.len() >= 3);
        for row in [
            0,
            1,
            SEGMENT_ROWS - 1,
            SEGMENT_ROWS,
            SEGMENT_ROWS + 1,
            rows - 1,
        ] {
            let expected = (row % 7 != 0).then(|| row.to_string());
            assert_eq!(set.cell(row, 0).unwrap().text, expected, "row {row}");
        }
        set.sort(Some((0, SortDirection::Descending)));
        assert_eq!(set.cell(0, 0).unwrap().text, Some((rows - 1).to_string()));
        assert_eq!(set.cell(rows - 1, 0).unwrap().text, None);
    }

    #[test]
    fn row_chunks_append_complete_rows_with_their_nulls_and_clips() {
        let mut data = set();
        let mut chunk = RowChunk::new(2, 4);
        chunk.write_i32(0, 4);
        chunk.write_string(1, Cow::Borrowed(b"Verdi"), EncodingType::Utf8);
        chunk.end_row();
        // A short row is padded with NULL; a value past the columns is ignored.
        chunk.write_i32(0, 5);
        chunk.end_row();
        chunk.write_i32(0, 6);
        chunk.write_string(1, Cow::Borrowed(&[b'B', 0, 0xE8, 0]), EncodingType::Utf16);
        chunk.write_i32(2, 99);
        chunk.end_row();
        // A row the driver did not finish is dropped.
        chunk.write_i32(0, 7);
        chunk.discard_partial_row();
        data.append(&mut chunk);

        assert_eq!(chunk.rows(), 0);
        assert_eq!(data.row_count(), 6);
        let text = |row, column| data.cell(row, column).unwrap().text;
        assert_eq!(text(1, 1), None, "rows already there are untouched");
        assert_eq!(text(2, 1).as_deref(), Some("Bianchi, \"Gino\""));
        assert_eq!(text(3, 0).as_deref(), Some("4"));
        assert_eq!(
            data.cell(3, 1),
            Some(CellValue {
                text: Some("Verd".into()),
                clipped: true
            })
        );
        assert_eq!(text(4, 1), None);
        assert_eq!(text(5, 0).as_deref(), Some("6"));
        assert_eq!(text(5, 1).as_deref(), Some("Bè"));
        assert!(!data.cell(5, 1).unwrap().clipped);
    }

    /// Checks that sorting a column of `values`, each text with what it is
    /// worth, shows them as a stable sort by worth does, NULLs last.
    fn sorts_by_worth<W: Ord>(
        kind: ColumnKind,
        values: &[Option<(String, W)>],
    ) -> Result<(), TestCaseError> {
        let mut set = ResultSet::new(vec![ResultColumn {
            name: "V".into(),
            kind,
        }]);
        for value in values {
            let text = |(text, _): &(String, W)| {
                ColumnValues::String(SqlString::from_utf8_string(text.clone()))
            };
            set.push_row(&[value.as_ref().map_or(ColumnValues::Null, text)], 1000);
        }
        for direction in [SortDirection::Ascending, SortDirection::Descending] {
            let mut expected: Vec<usize> = (0..values.len()).collect();
            expected.sort_by(|&a, &b| match (&values[a], &values[b]) {
                (Some((_, a)), Some((_, b))) if direction == SortDirection::Ascending => a.cmp(b),
                (Some((_, a)), Some((_, b))) => b.cmp(a),
                (a, b) => a.is_none().cmp(&b.is_none()),
            });
            set.sort(Some((0, direction)));
            let shown: Vec<usize> = (0..values.len()).map(|row| set.stored(row)).collect();
            prop_assert_eq!(shown, expected, "{:?}", direction);
        }
        set.sort(None);
        prop_assert!((0..values.len()).all(|row| set.stored(row) == row));
        Ok(())
    }

    /// An exact number of up to 38 digits and a way to write it. Its worth is
    /// the integer it is at scale 19. Many differ only in the last digit, where
    /// f64 cannot tell them apart.
    fn exact_number() -> impl Strategy<Value = (String, i128)> {
        const SCALE: u32 = 19;
        let near = select(vec![
            0,
            10i128.pow(SCALE),
            1234567890123456789 * 10i128.pow(SCALE),
            10i128.pow(37),
        ]);
        let worth = prop_oneof![
            (near, -3..=3i128, select(vec![1, 10i128.pow(SCALE)]))
                .prop_map(|(near, step, unit)| near + step * unit),
            -(10i128.pow(38) - 1)..10i128.pow(38),
        ];
        (worth, any::<bool>(), 0..3usize, any::<bool>()).prop_map(|(worth, negate, zeros, trim)| {
            let worth = if negate { -worth } else { worth };
            let (whole, fraction) = (
                worth.unsigned_abs() / 10u128.pow(SCALE),
                worth.unsigned_abs() % 10u128.pow(SCALE),
            );
            let sign = if worth < 0 || (worth == 0 && negate) {
                "-"
            } else {
                ""
            };
            let mut text = format!("{sign}{}{whole}.{fraction:019}", "0".repeat(zeros));
            if trim {
                text.truncate(text.trim_end_matches('0').trim_end_matches('.').len());
            }
            (text, worth)
        })
    }

    /// A datetimeoffset(7) as the grid shows it, worth its UTC instant in
    /// units of 100 ns. Few instants and many offsets, so local times mislead.
    fn offset_time() -> impl Strategy<Value = (String, i128)> {
        let date = |year, month, day| {
            chrono::NaiveDate::from_ymd_opt(year, month, day)
                .unwrap()
                .and_time(chrono::NaiveTime::MIN)
        };
        let near = select(vec![
            date(2024, 1, 1),
            date(2024, 3, 1),
            date(2023, 3, 1),
            date(1900, 3, 1),
            date(2000, 2, 29),
        ]);
        let seconds = prop_oneof![-3..=3i64, -90_000..=90_000i64];
        let anywhere = (0..3_652_000 * 86_400i64)
            .prop_map(move |seconds| date(1, 1, 2) + chrono::Duration::seconds(seconds));
        let utc = prop_oneof![
            3 => (near, seconds).prop_map(|(near, seconds)| near + chrono::Duration::seconds(seconds)),
            1 => anywhere,
        ];
        let ticks = prop_oneof![Just(0), 0..10_000_000i64];
        (utc, ticks, -14 * 60..=14 * 60i64).prop_map(|(utc, ticks, offset)| {
            let local = utc + chrono::Duration::minutes(offset);
            let sign = if offset < 0 { '-' } else { '+' };
            let (hours, minutes) = (offset.abs() / 60, offset.abs() % 60);
            let text = format!(
                "{}.{ticks:07} {sign}{hours:02}:{minutes:02}",
                local.format("%Y-%m-%d %H:%M:%S")
            );
            (
                text,
                i128::from(utc.and_utc().timestamp()) * 10_000_000 + i128::from(ticks),
            )
        })
    }

    proptest! {
        #[test]
        fn numbers_sort_by_their_exact_value(values in vec(option::weighted(0.9, exact_number()), 0..40)) {
            sorts_by_worth(ColumnKind::Number, &values)?;
        }

        #[test]
        fn offset_times_sort_by_their_instant(values in vec(option::weighted(0.9, offset_time()), 0..40)) {
            sorts_by_worth(ColumnKind::Date, &values)?;
        }

        #[test]
        fn texts_sort_by_their_lowercase_characters_then_exactly(
            // Shared beginnings, and characters whose lowercase is another length or ASCII.
            values in vec(option::weighted(0.9, "(Customer |customer |CUSTOMER 0)?[aAbBkKiI\u{212a}\u{130}ΣσςßÌì\u{0}😀]{0,4}"), 0..40)
        ) {
            let values: Vec<_> = values.into_iter().map(|value| value.map(|text: String| {
                let lowercase: Vec<char> = text.chars().flat_map(char::to_lowercase).collect();
                (text.clone(), (lowercase, text))
            })).collect();
            sorts_by_worth(ColumnKind::Text, &values)?;
        }

        #[test]
        fn text_among_numbers_sorts_after_them(
            values in vec(option::weighted(0.9, prop_oneof![
                (-20..20i32).prop_map(|n| (n.to_string(), (false, n, String::new()))),
                "[0-9]{1,2}[a-z]{1,2}|[g-m]{1,3}".prop_map(|text| (text.clone(), (true, 0, text))),
            ]), 0..40)
        ) {
            sorts_by_worth(ColumnKind::Number, &values)?;
        }
    }
}
