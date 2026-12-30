using System.Data.SqlTypes;
using System.Globalization;
using System.Text.Json;
using Microsoft.Data.SqlClient;

internal static partial class Program
{
    private static string? Exact(SqlDataReader reader, int i)
    {
        if (reader.IsDBNull(i)) return null;
        string type = reader.GetDataTypeName(i);
        return type switch
        {
            "decimal" or "numeric" => ValueText(reader.GetSqlDecimal(i), type, 0),
            // The reader keeps the schema it builds the first time.
            "time" or "datetime2" or "datetimeoffset" => ValueText(reader.GetValue(i), type, reader.GetColumnSchema()[i].NumericScale ?? 7),
            // A sql_variant does not tell the scale of its value: 7 loses nothing.
            _ => ValueText(reader.GetValue(i), type, 7)
        };
    }

    // The text the results grid shows, which quervio-core writes in format.rs.
    // Both are tested on crates/quervio-core/src/format/cases.json.
    private static string? ValueText(object value, string type, int scale)
    {
        string clock = scale == 0 ? "HH:mm:ss" : "HH:mm:ss." + new string('f', scale);
        return value switch
        {
            bool bit => bit ? "1" : "0",
            byte[] bytes => "0x" + Convert.ToHexString(bytes),
            DateTime date => date.ToString(type switch
            {
                "date" => "yyyy-MM-dd",
                "smalldatetime" => "yyyy-MM-dd HH:mm:ss",
                "datetime" => "yyyy-MM-dd HH:mm:ss.fff",
                _ => "yyyy-MM-dd " + clock
            }, Invariant),
            DateTimeOffset date => date.ToString("yyyy-MM-dd " + clock + " zzz", Invariant),
            TimeSpan time => new DateTime(time.Ticks).ToString(clock, Invariant),
            double number => WithoutExponent(number.ToString("R", Invariant)),
            float number => WithoutExponent(number.ToString("R", Invariant)),
            Guid guid => guid.ToString("D").ToUpperInvariant(),
            IFormattable other => other.ToString(null, Invariant),
            _ => value.ToString()
        };
    }

    // .NET writes 1E-05 and 1E+15 where the grid writes every digit.
    private static string WithoutExponent(string number)
    {
        int at = number.IndexOf('E');
        if (at < 0) return number;
        int exponent = int.Parse(number.AsSpan(at + 1), NumberStyles.AllowLeadingSign, Invariant);
        string sign = number[0] == '-' ? "-" : "", mantissa = number[sign.Length..at];
        // One digit comes before the point of the mantissa.
        string digits = mantissa.Replace(".", "");
        if (exponent < 0) return sign + "0." + new string('0', -exponent - 1) + digits;
        return digits.Length <= exponent + 1
            ? sign + digits.PadRight(exponent + 1, '0')
            : sign + digits[..(exponent + 1)] + "." + digits[(exponent + 1)..];
    }

    private static void TestValueText()
    {
        using var stream = typeof(Program).Assembly.GetManifestResourceStream("ValueTextCases")!;
        using var cases = JsonDocument.Parse(stream);
        if (cases.RootElement.GetArrayLength() == 0) throw new Exception("No value text cases.");
        foreach (var item in cases.RootElement.EnumerateArray())
        {
            string type = item.GetProperty("type").GetString()!, expected = item.GetProperty("text").GetString()!;
            string text = item.TryGetProperty("value", out var given) ? given.GetString()! : "";
            int scale = item.TryGetProperty("scale", out var digits) ? digits.GetInt32() : 0;
            // The CLR values SqlDataReader returns for each type.
            object value = type switch
            {
                "bit" => text == "1",
                "tinyint" => byte.Parse(text, Invariant),
                "smallint" => short.Parse(text, Invariant),
                "int" => int.Parse(text, Invariant),
                "bigint" => long.Parse(text, Invariant),
                "decimal" => SqlDecimal.Parse(text),
                "money" or "smallmoney" => Money(long.Parse(text, Invariant)),
                "float" => double.Parse(text, Invariant),
                "real" => float.Parse(text, Invariant),
                "datetime" => new SqlDateTime(item.GetProperty("days").GetInt32(), item.GetProperty("ticks").GetInt32()).Value,
                "date" or "smalldatetime" or "datetime2" => DateTime.Parse(text, Invariant),
                "datetimeoffset" => DateTimeOffset.Parse(text, Invariant),
                "time" => TimeSpan.Parse(text, Invariant),
                "uniqueidentifier" => Guid.Parse(text),
                "varbinary" => Convert.FromHexString(text),
                "nvarchar" => text,
                _ => throw new Exception("No such type in the value text cases: " + type)
            };
            string? actual = ValueText(value, type, scale);
            if (actual != expected) throw new Exception($"{type} {text} reads {actual} instead of {expected}.");
        }

        static decimal Money(long scaled)
        {
            ulong size = scaled < 0 ? 0 - (ulong)scaled : (ulong)scaled;
            return new decimal((int)size, (int)(size >> 32), 0, scaled < 0, 4);
        }
    }
}
