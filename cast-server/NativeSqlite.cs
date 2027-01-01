using System.Runtime.InteropServices;
using System.Text;

namespace FoominiCast;

/// <summary>
/// Cross-platform zero-dependency P/Invoke SQLite reader (Windows sqlite3.dll & Linux libsqlite3.so.0).
/// Opens metadb.sqlite / config.sqlite strictly READ-ONLY so foobar2000 is never locked.
/// </summary>
public sealed class NativeSqlite : IDisposable
{
    private const int SQLITE_OK = 0;
    private const int SQLITE_ROW = 100;
    private const int SQLITE_OPEN_READONLY = 0x00000001;
    private const int SQLITE_OPEN_URI = 0x00000040;

    private IntPtr _db;

    [DllImport("sqlite3", CallingConvention = CallingConvention.Cdecl)]
    private static extern int sqlite3_open_v2(
        [MarshalAs(UnmanagedType.LPUTF8Str)] string filename,
        out IntPtr ppDb,
        int flags,
        IntPtr zVfs);

    [DllImport("sqlite3", CallingConvention = CallingConvention.Cdecl)]
    private static extern int sqlite3_busy_timeout(IntPtr db, int ms);

    [DllImport("sqlite3", CallingConvention = CallingConvention.Cdecl)]
    private static extern int sqlite3_close(IntPtr db);

    [DllImport("sqlite3", CallingConvention = CallingConvention.Cdecl)]
    private static extern int sqlite3_prepare_v2(
        IntPtr db,
        [MarshalAs(UnmanagedType.LPUTF8Str)] string zSql,
        int nByte,
        out IntPtr ppStmt,
        out IntPtr pzTail);

    [DllImport("sqlite3", CallingConvention = CallingConvention.Cdecl)]
    private static extern int sqlite3_step(IntPtr stmt);

    [DllImport("sqlite3", CallingConvention = CallingConvention.Cdecl)]
    private static extern int sqlite3_finalize(IntPtr stmt);

    [DllImport("sqlite3", CallingConvention = CallingConvention.Cdecl)]
    private static extern IntPtr sqlite3_column_text(IntPtr stmt, int iCol);

    [DllImport("sqlite3", CallingConvention = CallingConvention.Cdecl)]
    private static extern IntPtr sqlite3_column_blob(IntPtr stmt, int iCol);

    [DllImport("sqlite3", CallingConvention = CallingConvention.Cdecl)]
    private static extern int sqlite3_column_bytes(IntPtr stmt, int iCol);

    [DllImport("sqlite3", CallingConvention = CallingConvention.Cdecl)]
    private static extern long sqlite3_column_int64(IntPtr stmt, int iCol);

    private static bool _resolverInstalled;
    public static void RegisterDllDirectory(string? foocolorRoot)
    {
        if (_resolverInstalled) return;
        _resolverInstalled = true;
        var winDll = string.IsNullOrEmpty(foocolorRoot) ? "" : Path.Combine(foocolorRoot, "sqlite3.dll");
        NativeLibrary.SetDllImportResolver(typeof(NativeSqlite).Assembly, (name, asm, path) =>
        {
            if (name != "sqlite3") return IntPtr.Zero;
            if (RuntimeInformation.IsOSPlatform(OSPlatform.Windows))
            {
                if (!string.IsNullOrEmpty(winDll) && File.Exists(winDll) && NativeLibrary.TryLoad(winDll, out var h))
                    return h;
                if (NativeLibrary.TryLoad("sqlite3.dll", asm, path, out var h2)) return h2;
            }
            else
            {
                foreach (var lib in new[] { "libsqlite3.so.0", "libsqlite3.so", "/usr/lib/x86_64-linux-gnu/libsqlite3.so.0", "/usr/lib/aarch64-linux-gnu/libsqlite3.so.0" })
                {
                    if (NativeLibrary.TryLoad(lib, out var h)) return h;
                }
            }
            return IntPtr.Zero;
        });
    }

    public NativeSqlite(string dbPath)
    {
        var norm = dbPath.Replace('\\', '/');
        var uri = norm.StartsWith('/') ? $"file://{norm}?mode=ro" : $"file:///{norm}?mode=ro";
        int rc = sqlite3_open_v2(uri, out _db, SQLITE_OPEN_READONLY | SQLITE_OPEN_URI, IntPtr.Zero);
        if (rc != SQLITE_OK)
        {
            rc = sqlite3_open_v2(dbPath, out _db, SQLITE_OPEN_READONLY, IntPtr.Zero);
        }
        if (rc != SQLITE_OK || _db == IntPtr.Zero)
            throw new IOException($"Failed to open SQLite database '{dbPath}' (rc={rc})");
        sqlite3_busy_timeout(_db, 3000);
    }

    public void Query(string sql, Action<RowReader> onRow)
    {
        int rc = sqlite3_prepare_v2(_db, sql, -1, out var stmt, out _);
        if (rc != SQLITE_OK || stmt == IntPtr.Zero) return;
        try
        {
            var reader = new RowReader(stmt);
            while (sqlite3_step(stmt) == SQLITE_ROW)
            {
                onRow(reader);
            }
        }
        finally
        {
            sqlite3_finalize(stmt);
        }
    }

    public readonly struct RowReader
    {
        private readonly IntPtr _stmt;
        internal RowReader(IntPtr stmt) => _stmt = stmt;

        public string GetString(int col)
        {
            var ptr = sqlite3_column_text(_stmt, col);
            if (ptr == IntPtr.Zero) return string.Empty;
            int len = sqlite3_column_bytes(_stmt, col);
            if (len <= 0) return string.Empty;
            return Marshal.PtrToStringUTF8(ptr, len) ?? string.Empty;
        }

        public byte[] GetBlob(int col)
        {
            var ptr = sqlite3_column_blob(_stmt, col);
            int len = sqlite3_column_bytes(_stmt, col);
            if (ptr == IntPtr.Zero || len <= 0) return Array.Empty<byte>();
            var buf = new byte[len];
            Marshal.Copy(ptr, buf, 0, len);
            return buf;
        }

        public long GetInt64(int col) => sqlite3_column_int64(_stmt, col);
    }

    public void Dispose()
    {
        if (_db != IntPtr.Zero)
        {
            sqlite3_close(_db);
            _db = IntPtr.Zero;
        }
    }
}
