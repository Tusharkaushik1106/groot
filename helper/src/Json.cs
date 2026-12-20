// Minimal, allocation-light JSON reader/writer (C# 5). Objects -> Dictionary<string,object>,
// arrays -> List<object>, numbers -> double, strings, bools, null.
using System;
using System.Collections;
using System.Collections.Generic;
using System.Globalization;
using System.Text;

namespace Groot
{
    sealed class JObj : Dictionary<string, object>
    {
        public JObj() : base(StringComparer.Ordinal) { }
    }

    sealed class JNull { }

    static class Json
    {
        /// Writes an explicit null (plain C# null values are omitted from objects).
        public static readonly object Null = new JNull();

        public static object Parse(string s)
        {
            int i = 0;
            object v = ParseValue(s, ref i);
            SkipWs(s, ref i);
            if (i != s.Length) throw new FormatException("trailing characters at " + i);
            return v;
        }

        static void SkipWs(string s, ref int i)
        {
            while (i < s.Length)
            {
                char c = s[i];
                if (c == ' ' || c == '\t' || c == '\r' || c == '\n' || c == (char)0xFEFF) i++;
                else break;
            }
        }

        static object ParseValue(string s, ref int i)
        {
            SkipWs(s, ref i);
            if (i >= s.Length) throw new FormatException("unexpected end");
            char c = s[i];
            if (c == '{')
            {
                i++;
                var o = new JObj();
                SkipWs(s, ref i);
                if (i < s.Length && s[i] == '}') { i++; return o; }
                while (true)
                {
                    SkipWs(s, ref i);
                    if (i >= s.Length || s[i] != '"') throw new FormatException("expected key at " + i);
                    string k = ParseString(s, ref i);
                    SkipWs(s, ref i);
                    if (i >= s.Length || s[i] != ':') throw new FormatException("expected : at " + i);
                    i++;
                    o[k] = ParseValue(s, ref i);
                    SkipWs(s, ref i);
                    if (i >= s.Length) throw new FormatException("unexpected end in object");
                    if (s[i] == ',') { i++; continue; }
                    if (s[i] == '}') { i++; return o; }
                    throw new FormatException("expected , or } at " + i);
                }
            }
            if (c == '[')
            {
                i++;
                var a = new List<object>();
                SkipWs(s, ref i);
                if (i < s.Length && s[i] == ']') { i++; return a; }
                while (true)
                {
                    a.Add(ParseValue(s, ref i));
                    SkipWs(s, ref i);
                    if (i >= s.Length) throw new FormatException("unexpected end in array");
                    if (s[i] == ',') { i++; continue; }
                    if (s[i] == ']') { i++; return a; }
                    throw new FormatException("expected , or ] at " + i);
                }
            }
            if (c == '"') return ParseString(s, ref i);
            if (c == 't' && string.CompareOrdinal(s, i, "true", 0, 4) == 0) { i += 4; return true; }
            if (c == 'f' && string.CompareOrdinal(s, i, "false", 0, 5) == 0) { i += 5; return false; }
            if (c == 'n' && string.CompareOrdinal(s, i, "null", 0, 4) == 0) { i += 4; return null; }
            int start = i;
            while (i < s.Length)
            {
                char d = s[i];
                if ((d >= '0' && d <= '9') || d == '-' || d == '+' || d == '.' || d == 'e' || d == 'E') i++;
                else break;
            }
            if (start == i) throw new FormatException("unexpected character at " + i);
            return double.Parse(s.Substring(start, i - start), NumberStyles.Float, CultureInfo.InvariantCulture);
        }

        static string ParseString(string s, ref int i)
        {
            i++; // opening quote
            StringBuilder sb = null;
            int runStart = i;
            while (i < s.Length)
            {
                char c = s[i];
                if (c == '"')
                {
                    string result;
                    if (sb == null) result = s.Substring(runStart, i - runStart);
                    else { sb.Append(s, runStart, i - runStart); result = sb.ToString(); }
                    i++;
                    return result;
                }
                if (c == '\\')
                {
                    if (sb == null) sb = new StringBuilder();
                    sb.Append(s, runStart, i - runStart);
                    i++;
                    if (i >= s.Length) break;
                    char e = s[i];
                    switch (e)
                    {
                        case '"': sb.Append('"'); break;
                        case '\\': sb.Append('\\'); break;
                        case '/': sb.Append('/'); break;
                        case 'b': sb.Append('\b'); break;
                        case 'f': sb.Append('\f'); break;
                        case 'n': sb.Append('\n'); break;
                        case 'r': sb.Append('\r'); break;
                        case 't': sb.Append('\t'); break;
                        case 'u':
                            if (i + 4 >= s.Length) throw new FormatException("bad \\u escape");
                            sb.Append((char)int.Parse(s.Substring(i + 1, 4), NumberStyles.HexNumber, CultureInfo.InvariantCulture));
                            i += 4;
                            break;
                        default: throw new FormatException("bad escape");
                    }
                    i++;
                    runStart = i;
                    continue;
                }
                i++;
            }
            throw new FormatException("unterminated string");
        }

        public static string Serialize(object o)
        {
            var sb = new StringBuilder(256);
            Write(sb, o);
            return sb.ToString();
        }

        public static void Write(StringBuilder sb, object o)
        {
            if (o == null || o is JNull) { sb.Append("null"); return; }
            string str = o as string;
            if (str != null) { WriteString(sb, str); return; }
            if (o is bool) { sb.Append((bool)o ? "true" : "false"); return; }
            if (o is int || o is long || o is short || o is uint || o is byte || o is ushort)
            {
                sb.Append(Convert.ToInt64(o).ToString(CultureInfo.InvariantCulture));
                return;
            }
            if (o is ulong) { sb.Append(((ulong)o).ToString(CultureInfo.InvariantCulture)); return; }
            if (o is double || o is float || o is decimal)
            {
                double d = Convert.ToDouble(o);
                if (double.IsNaN(d) || double.IsInfinity(d)) sb.Append("null");
                else if (d == Math.Floor(d) && Math.Abs(d) < 1e15) sb.Append(((long)d).ToString(CultureInfo.InvariantCulture));
                else sb.Append(d.ToString("R", CultureInfo.InvariantCulture));
                return;
            }
            var dict = o as IDictionary<string, object>;
            if (dict != null)
            {
                sb.Append('{');
                bool first = true;
                foreach (var kv in dict)
                {
                    if (kv.Value == null) continue; // omit undefined/optional fields
                    if (!first) sb.Append(',');
                    first = false;
                    WriteString(sb, kv.Key);
                    sb.Append(':');
                    Write(sb, kv.Value);
                }
                sb.Append('}');
                return;
            }
            var en = o as IEnumerable;
            if (en != null)
            {
                sb.Append('[');
                bool first = true;
                foreach (object x in en)
                {
                    if (!first) sb.Append(',');
                    first = false;
                    Write(sb, x);
                }
                sb.Append(']');
                return;
            }
            WriteString(sb, o.ToString());
        }

        public static void WriteString(StringBuilder sb, string s)
        {
            sb.Append('"');
            int runStart = 0;
            for (int i = 0; i < s.Length; i++)
            {
                char c = s[i];
                string esc = null;
                if (c == '"') esc = "\\\"";
                else if (c == '\\') esc = "\\\\";
                else if (c == '\n') esc = "\\n";
                else if (c == '\r') esc = "\\r";
                else if (c == '\t') esc = "\\t";
                else if (c < 0x20 || c == (char)0x2028 || c == (char)0x2029) esc = "\\u" + ((int)c).ToString("x4");
                else if (char.IsSurrogate(c))
                {
                    // Lone surrogates would produce invalid UTF-8; escape them.
                    bool paired = char.IsHighSurrogate(c) && i + 1 < s.Length && char.IsLowSurrogate(s[i + 1]);
                    if (paired) { i++; continue; }
                    esc = "\\u" + ((int)c).ToString("x4");
                }
                if (esc != null)
                {
                    if (i > runStart) sb.Append(s, runStart, i - runStart);
                    sb.Append(esc);
                    runStart = i + 1;
                }
            }
            if (s.Length > runStart) sb.Append(s, runStart, s.Length - runStart);
            sb.Append('"');
        }

        // ---- typed getters ----
        public static object Get(IDictionary<string, object> d, string k)
        {
            object v;
            if (d != null && d.TryGetValue(k, out v)) return v;
            return null;
        }
        public static string Str(IDictionary<string, object> d, string k, string def)
        {
            object v = Get(d, k);
            if (v == null) return def;
            string s = v as string;
            if (s != null) return s;
            if (v is double) return ((double)v).ToString(CultureInfo.InvariantCulture);
            return v.ToString();
        }
        public static double Num(IDictionary<string, object> d, string k, double def)
        {
            object v = Get(d, k);
            if (v is double) return (double)v;
            if (v is bool) return (bool)v ? 1 : 0;
            string s = v as string;
            double r;
            if (s != null && double.TryParse(s, NumberStyles.Float, CultureInfo.InvariantCulture, out r)) return r;
            return def;
        }
        public static bool Has(IDictionary<string, object> d, string k)
        {
            return Get(d, k) != null;
        }
        public static int Int(IDictionary<string, object> d, string k, int def)
        {
            double v = Num(d, k, double.NaN);
            if (double.IsNaN(v)) return def;
            return (int)Math.Round(v);
        }
        public static long Long(IDictionary<string, object> d, string k, long def)
        {
            double v = Num(d, k, double.NaN);
            if (double.IsNaN(v)) return def;
            return (long)Math.Round(v);
        }
        public static bool Bool(IDictionary<string, object> d, string k, bool def)
        {
            object v = Get(d, k);
            if (v is bool) return (bool)v;
            return def;
        }
        public static IDictionary<string, object> Obj(IDictionary<string, object> d, string k)
        {
            return Get(d, k) as IDictionary<string, object>;
        }
        public static List<object> Arr(IDictionary<string, object> d, string k)
        {
            return Get(d, k) as List<object>;
        }
    }
}
