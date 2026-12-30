using System.Globalization;
using DocumentFormat.OpenXml;
using DocumentFormat.OpenXml.Packaging;
using DocumentFormat.OpenXml.Spreadsheet;

internal static partial class Program
{
    // Match the style pairs in the shared styles.xml. The second style in
    // each pair supplies the stripe, including on SQL NULLs.
    private static (uint Style, string? Number) ExcelValue(string type, string text)
    {
        switch (type)
        {
            case "bigint" or "int" or "smallint" or "tinyint" or "bit" or "decimal" or "numeric"
                or "money" or "smallmoney" or "float" or "real":
                var unsigned = text.AsSpan();
                if (unsigned.StartsWith("-")) unsigned = unsigned[1..];
                int point = unsigned.IndexOf('.');
                var whole = point < 0 ? unsigned : unsigned[..point];
                var fraction = point < 0 ? default : unsigned[(point + 1)..];
                if (whole.IsEmpty || whole.Length > 1 && whole[0] == '0'
                    || point >= 0 && fraction.IsEmpty
                    || whole.TrimStart('0').Length + fraction.Length > 15
                    || whole.ContainsAnyExceptInRange('0', '9') || fraction.ContainsAnyExceptInRange('0', '9')
                    || text.StartsWith('-') && whole[0] == '0' && fraction.TrimStart('0').IsEmpty)
                    return (4, null);
                return (18 + 2 * (uint)fraction.Length, text);
            case "datetimeoffset":
                return (6, null);
            case "date" or "datetime" or "datetime2" or "smalldatetime":
                if (!DateTime.TryParseExact(text, type == "date" ? "yyyy-MM-dd" : "yyyy-MM-dd HH:mm:ss.FFFFFFF", Invariant,
                    DateTimeStyles.None, out var date) || date.Year < 1900 || date.Ticks % TimeSpan.TicksPerMillisecond != 0)
                    return (6, null);
                double serial = date.ToOADate();
                if (serial < 61) serial--; // Excel's fictitious 1900-02-29
                if (serial >= 1_000_000 && date.Millisecond != 0) return (6, null);
                return (type == "date" ? 8u : date.Millisecond == 0 ? 10u : 12u, serial.ToString("R", Invariant));
            case "time":
                if (!TimeSpan.TryParseExact(text, "c", Invariant, out var time) || time.Ticks % TimeSpan.TicksPerMillisecond != 0)
                    return (6, null);
                return (time.Milliseconds == 0 ? 14u : 16u, time.TotalDays.ToString("R", Invariant));
            default:
                return (2, null);
        }
    }

    private static int ExcelWidth(string? text, int padding)
    {
        int width = padding;
        if (text is not null)
            foreach (char ch in text)
            {
                width += ch is 'W' or 'M' or '@' or '\t' or >= '\u2e80' ? 2 : 1;
                if (width >= 60) break;
            }
        return Math.Clamp(width, 12, 60);
    }

    private static string ColumnName(int column)
    {
        string name = "";
        for (int n = column; n > 0; n /= 26)
        {
            n--;
            name = (char)('A' + n % 26) + name;
        }
        return name;
    }

    private static long WriteWorkbook(string path, string[] headers, IEnumerable<string?[]> records, string[]? types = null)
    {
        // SqlDataReader is forward-only. Size from a bounded prefix without
        // running the query twice or materializing the whole result.
        using var rows = records.GetEnumerator();
        var sample = new List<string?[]>();
        int budget = 1_000_000;
        var widths = headers.Select(h => ExcelWidth(h, 5)).ToArray();
        while (sample.Count < 512 && budget > 0 && rows.MoveNext())
        {
            var record = rows.Current;
            sample.Add(record);
            for (int i = 0; i < record.Length; i++)
            {
                widths[i] = Math.Max(widths[i], ExcelWidth(record[i], 3));
                budget -= 16 + (record[i]?.Length ?? 0);
            }
        }

        using var doc = SpreadsheetDocument.Create(path, SpreadsheetDocumentType.Workbook);
        var workbook = doc.AddWorkbookPart();
        workbook.Workbook = new Workbook();
        var styles = workbook.AddNewPart<WorkbookStylesPart>();
        using (var stream = typeof(Program).Assembly.GetManifestResourceStream("ExcelStyles")!)
            styles.FeedData(stream);
        var worksheet = workbook.AddNewPart<WorksheetPart>();
        var names = Enumerable.Range(1, headers.Length).Select(ColumnName).ToArray();
        long index = 0;
        using (var writer = OpenXmlWriter.Create(worksheet))
        {
            writer.WriteStartElement(new Worksheet());
            writer.WriteElement(new SheetViews(new SheetView(
                new Pane { VerticalSplit = 1, TopLeftCell = "A2", ActivePane = PaneValues.BottomLeft, State = PaneStateValues.Frozen },
                new Selection { Pane = PaneValues.BottomLeft, ActiveCell = "A2", SequenceOfReferences = new ListValue<StringValue> { InnerText = "A2" } }
            ) { WorkbookViewId = 0U }));
            var columns = new Columns();
            for (uint i = 0; i < widths.Length; i++)
            {
                int minimum = types?[i] switch {
                    "datetime" or "datetime2" or "smalldatetime" => 26,
                    "time" or "date" => 15,
                    "decimal" or "numeric" or "money" or "smallmoney" or "float" or "real" or "bigint" => 21,
                    "int" => 14,
                    _ => 12
                };
                columns.Append(new Column { Min = i + 1, Max = i + 1, Width = Math.Max(minimum, widths[i]), CustomWidth = true });
            }
            if (columns.HasChildren) writer.WriteElement(columns);
            writer.WriteStartElement(new SheetData());
            void WriteRow(string?[] cells)
            {
                if (index >= 1048576) throw new Exception("Excel worksheet row limit reached. Export CSV instead.");
                writer.WriteStartElement(new Row());
                uint stripe = (uint)((index + 1) % 2);
                for (int i = 0; i < cells.Length; i++)
                {
                    string? text = cells[i];
                    if (text?.Length > 32767) throw new Exception($"Row {index}, column {names[i]}: Excel cells hold at most 32,767 characters. Export CSV instead.");
                    var cell = new Cell { CellReference = names[i] + (index + 1) };
                    var (style, number) = index == 0 || text is null ? (2u, null) : ExcelValue(types?[i] ?? "", text);
                    cell.StyleIndex = index == 0 ? 1u : style + stripe;
                    if (number is not null) cell.CellValue = new CellValue(number);
                    else if (text is not null)
                    {
                        cell.DataType = CellValues.InlineString;
                        cell.InlineString = new InlineString(new Text(ExcelText(text)) { Space = SpaceProcessingModeValues.Preserve });
                    }
                    writer.WriteElement(cell);
                }
                writer.WriteEndElement();
                if (index > 0 && index % 2000 == 0) Progress("Exporting Excel", index);
                index++;
            }
            WriteRow(headers);
            foreach (var record in sample) WriteRow(record);
            while (rows.MoveNext()) WriteRow(rows.Current);
            writer.WriteEndElement();
            if (names.Length > 0) writer.WriteElement(new AutoFilter { Reference = $"A1:{names[^1]}{index}" });
            writer.WriteEndElement();
        }
        workbook.Workbook.Append(new Sheets(new Sheet { Id = workbook.GetIdOfPart(worksheet), SheetId = 1, Name = "Data" }));
        workbook.Workbook.Save();
        return index - 1;
    }
}
