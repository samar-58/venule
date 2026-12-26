package dev.venule.services;

import android.content.Context;
import android.database.Cursor;
import android.database.CursorWindow;
import android.database.SQLException;
import android.database.sqlite.SQLiteCursor;
import android.database.sqlite.SQLiteDatabase;
import android.database.sqlite.SQLiteDatabaseCorruptException;
import android.database.sqlite.SQLiteProgram;
import android.database.sqlite.SQLiteStatement;
import dev.venule.VenuleActivity;
import dev.venule.Call;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;

/** SQLite database with one serial background queue per database. Wire format: framework/core/database.blood. */
public final class Database {
    private static final ConcurrentHashMap<Integer, DbHandle> openDbs = new ConcurrentHashMap<>();
    private static final AtomicInteger nextId = new AtomicInteger();
    private static final String DAMAGED = "database damaged";
    private static boolean closeRegistered;
    /** The queues of an app that was opened again, which still have to let go of its databases. UI thread only. */
    private static List<ExecutorService> closing = new ArrayList<>();

    private Database() {}

    private static final class DbHandle {
        final ExecutorService queue = Executors.newSingleThreadExecutor();
        SQLiteDatabase db;
        File file; // Null for one in memory, and for a copy that was set aside before.
        boolean damaged;

        void close() {
            if (db == null) return;
            try {
                // An open transaction would keep Android's connection, and with it the lock, after closing.
                while (db.inTransaction()) db.endTransaction();
            } catch (RuntimeException ignored) {} // It is over all the same.
            try { db.close(); } catch (RuntimeException ignored) {}
            db = null;
        }

        /** Moves a damaged database away, where it can still be opened to read what is left, and closes this one. */
        void setAside() {
            damaged = true;
            close();
            String name = file.getPath().substring(0, file.getPath().length() - ".sqlite".length()) + ".damaged";
            if (new File(name + ".sqlite").exists()) name += "-" + System.currentTimeMillis();
            for (String part : new String[] {"", "-journal", "-wal", "-shm"}) {
                new File(file.getPath() + part).renameTo(new File(name + ".sqlite" + part));
            }
        }

        void fail(Call call, Exception e) {
            boolean found = false;
            for (Throwable t = e; t != null; t = t.getCause()) found |= t instanceof SQLiteDatabaseCorruptException;
            if (found && file != null) setAside();
            if (damaged) call.fail(DAMAGED); else call.fail(e);
        }
    }

    private interface Work { void on(SQLiteDatabase db) throws Exception; }

    /** Runs {@code work} on the queue of the database the call names. */
    private static void enqueue(Call call, Work work) {
        DbHandle handle = openDbs.get((int) call.number(0));
        if (handle == null) { call.fail("database not open"); return; }
        handle.queue.execute(() -> {
            if (handle.db == null) { call.fail(handle.damaged ? DAMAGED : "database closed"); return; }
            try { work.on(handle.db); } catch (Exception e) { handle.fail(call, e); }
        });
    }

    private static final class Value {
        final int tag; // 0=null, 1=i64, 2=f64, 3=text, 4=bytes
        final long intVal;
        final double floatVal;
        final String textVal;
        final byte[] bytesVal;

        Value(int tag, long i, double d, String s, byte[] b) {
            this.tag = tag;
            this.intVal = i;
            this.floatVal = d;
            this.textVal = s;
            this.bytesVal = b;
        }
    }

    private static List<Value> decodeValues(ByteBuffer in) {
        if (in.remaining() < 4) throw new IllegalArgumentException("malformed parameters");
        int count = in.getInt();
        if (count < 0) throw new IllegalArgumentException("malformed parameters");
        ArrayList<Value> values = new ArrayList<>(count);
        for (int i = 0; i < count; i++) {
            if (in.remaining() < 1) throw new IllegalArgumentException("malformed parameters");
            int tag = in.get() & 0xFF;
            if (tag == 0) {
                values.add(new Value(0, 0, 0, null, null));
            } else if (tag == 1) {
                if (in.remaining() < 8) throw new IllegalArgumentException("malformed parameters");
                values.add(new Value(1, in.getLong(), 0, null, null));
            } else if (tag == 2) {
                if (in.remaining() < 8) throw new IllegalArgumentException("malformed parameters");
                values.add(new Value(2, 0, Double.longBitsToDouble(in.getLong()), null, null));
            } else if (tag == 3) {
                if (in.remaining() < 4) throw new IllegalArgumentException("malformed parameters");
                int len = in.getInt();
                if (len < 0 || len > in.remaining()) throw new IllegalArgumentException("malformed parameters");
                byte[] b = new byte[len];
                in.get(b);
                values.add(new Value(3, 0, 0, new String(b, StandardCharsets.UTF_8), null));
            } else if (tag == 4) {
                if (in.remaining() < 4) throw new IllegalArgumentException("malformed parameters");
                int len = in.getInt();
                if (len < 0 || len > in.remaining()) throw new IllegalArgumentException("malformed parameters");
                byte[] b = new byte[len];
                in.get(b);
                values.add(new Value(4, 0, 0, null, b));
            } else {
                throw new IllegalArgumentException("unknown parameter type");
            }
        }
        return values;
    }

    private static void bindAll(SQLiteProgram program, List<Value> values) {
        for (int i = 0; i < values.size(); i++) {
            int idx = i + 1;
            Value v = values.get(i);
            switch (v.tag) {
                case 0: program.bindNull(idx); break;
                case 1: program.bindLong(idx, v.intVal); break;
                case 2: program.bindDouble(idx, v.floatVal); break;
                case 3: program.bindString(idx, v.textVal); break;
                case 4: program.bindBlob(idx, v.bytesVal); break;
                default: throw new IllegalArgumentException("unknown parameter type");
            }
        }
    }

    private static void putIntLE(ByteArrayOutputStream out, int v) {
        out.write(v & 0xFF);
        out.write((v >>> 8) & 0xFF);
        out.write((v >>> 16) & 0xFF);
        out.write((v >>> 24) & 0xFF);
    }

    private static void putLongLE(ByteArrayOutputStream out, long v) {
        for (int shift = 0; shift < 64; shift += 8) out.write((int) ((v >>> shift) & 0xFF));
    }

    private static long queryLong(SQLiteDatabase db, String sql) {
        try (Cursor c = db.rawQuery(sql, null)) {
            return c.moveToFirst() ? c.getLong(0) : 0L;
        }
    }

    public static void open(Call call) {
        call.answersSoon();
        String name = call.arg(0);
        boolean inMemory = ":memory:".equals(name);
        if (!inMemory && !Files.validName(name)) { call.fail("invalid database name"); return; }

        if (!closeRegistered) {
            closeRegistered = true;
            VenuleActivity.addClose(Database::closeAll);
        }

        Context app = VenuleActivity.context().getApplicationContext();
        int id = nextId.incrementAndGet();
        DbHandle handle = new DbHandle();
        openDbs.put(id, handle);
        List<ExecutorService> before = closing;

        handle.queue.execute(() -> {
            try {
                for (ExecutorService queue : before) queue.awaitTermination(5, TimeUnit.SECONDS);
                SQLiteDatabase db;
                if (inMemory) {
                    db = SQLiteDatabase.create(null);
                } else {
                    File dir = new File(app.getFilesDir(), "venule-db");
                    if (!dir.exists()) dir.mkdirs();
                    File file = new File(dir, name + ".sqlite");
                    if (!name.contains(".damaged")) handle.file = file;
                    // Not enableWriteAheadLogging, which reads on other connections: changes() would be theirs.
                    db = SQLiteDatabase.openOrCreateDatabase(file.getPath(), null, damaged -> {}); // Android's own handler deletes it.
                }
                handle.db = db;
                queryLong(db, "SELECT count(*) FROM sqlite_master"); // Notices most damage now, and not with the first write.
                try (Cursor c = db.rawQuery("PRAGMA busy_timeout = 5000", null)) { c.moveToFirst(); }
                db.setForeignKeyConstraintsEnabled(true);
                call.reply(String.valueOf(id));
            } catch (Exception e) {
                openDbs.remove(id);
                handle.queue.shutdown();
                handle.fail(call, e);
                handle.close();
            }
        });
    }

    public static void close(Call call) {
        call.answersSoon();
        int id = (int) call.number(0);
        DbHandle handle = openDbs.remove(id);
        if (handle == null) { call.fail("database not open"); return; }
        handle.queue.execute(() -> {
            handle.close();
            call.reply();
        });
        handle.queue.shutdown();
    }

    /** Closes every open database when the app closes or reloads, once what it asked for is done. */
    public static void closeAll() {
        ArrayList<DbHandle> all = new ArrayList<>(openDbs.values());
        openDbs.clear();
        if (all.isEmpty()) return;
        closing = new ArrayList<>();
        for (DbHandle handle : all) {
            handle.queue.execute(handle::close);
            handle.queue.shutdown();
            closing.add(handle.queue);
        }
    }

    public static void run(Call call) {
        call.answersSoon();
        String sql = call.arg(1);
        byte[] body = call.body;
        enqueue(call, db -> {
            List<Value> values = body.length > 0
                ? decodeValues(ByteBuffer.wrap(body).order(ByteOrder.LITTLE_ENDIAN))
                : List.of();
            try (SQLiteStatement stmt = db.compileStatement(sql)) {
                bindAll(stmt, values);
                stmt.execute();
            }
            long changes = queryLong(db, "SELECT changes()");
            long rowid = queryLong(db, "SELECT last_insert_rowid()");
            call.reply(String.valueOf(changes), String.valueOf(rowid));
        });
    }

    public static void query(Call call) {
        call.answersSoon();
        String sql = call.arg(1);
        byte[] body = call.body;
        enqueue(call, db -> {
            List<Value> values = body.length > 0
                ? decodeValues(ByteBuffer.wrap(body).order(ByteOrder.LITTLE_ENDIAN))
                : List.of();
            // rawQueryWithFactory lets us bind typed values directly onto SQLiteQuery (a SQLiteProgram),
            // unlike rawQuery(sql, String[]) which coerces everything to TEXT.
            try (Cursor cursor = db.rawQueryWithFactory((sqldb, master, editTable, query) -> {
                bindAll(query, values);
                SQLiteCursor rows = new SQLiteCursor(master, editTable, query);
                // Each row must fit in this, and usually gets 2 MB. A photo can be saved larger than that.
                rows.setWindow(new CursorWindow("venule", 32L * 1024 * 1024));
                return rows;
            }, sql, null, null)) {
                String[] cols = cursor.getColumnNames();
                int colCount = cols.length;
                ByteArrayOutputStream out = new ByteArrayOutputStream();
                putIntLE(out, 0); // row_count placeholder
                putIntLE(out, colCount);
                int rowCount = 0;
                while (cursor.moveToNext()) {
                    rowCount++;
                    for (int c = 0; c < colCount; c++) {
                        int type = cursor.getType(c);
                        if (type == Cursor.FIELD_TYPE_NULL) {
                            out.write(0);
                        } else if (type == Cursor.FIELD_TYPE_INTEGER) {
                            out.write(1);
                            putLongLE(out, cursor.getLong(c));
                        } else if (type == Cursor.FIELD_TYPE_FLOAT) {
                            out.write(2);
                            putLongLE(out, Double.doubleToRawLongBits(cursor.getDouble(c)));
                        } else if (type == Cursor.FIELD_TYPE_STRING) {
                            out.write(3);
                            byte[] utf8 = cursor.getString(c).getBytes(StandardCharsets.UTF_8);
                            putIntLE(out, utf8.length);
                            out.write(utf8);
                        } else {
                            out.write(4);
                            byte[] blob = cursor.getBlob(c);
                            if (blob == null) blob = new byte[0];
                            putIntLE(out, blob.length);
                            out.write(blob);
                        }
                    }
                }
                byte[] packed = out.toByteArray();
                packed[0] = (byte) (rowCount & 0xFF);
                packed[1] = (byte) ((rowCount >>> 8) & 0xFF);
                packed[2] = (byte) ((rowCount >>> 16) & 0xFF);
                packed[3] = (byte) ((rowCount >>> 24) & 0xFF);
                call.reply(packed, cols);
            }
        });
    }

    /**
     * Undoes a transaction that couldn't be saved. SQLite keeps it open, for example when a deferred foreign key is
     * missing, and everything written later would be lost with it. Android thinks it ended and refuses a ROLLBACK.
     */
    private static void undo(SQLiteDatabase db) {
        try {
            db.execSQL("CREATE TEMP TABLE IF NOT EXISTS venule_undo (x CHECK (x))");
            db.execSQL("INSERT OR ROLLBACK INTO venule_undo VALUES (0)"); // Always fails, and that undoes it.
        } catch (SQLException ignored) {}
    }

    public static void batch(Call call) {
        call.answersSoon();
        byte[] body = call.body;
        enqueue(call, db -> {
            ByteBuffer in = ByteBuffer.wrap(body).order(ByteOrder.LITTLE_ENDIAN);
            if (in.remaining() < 4) { call.fail("malformed batch"); return; }
            int stmtCount = in.getInt();
            if (stmtCount < 0) { call.fail("malformed batch"); return; }

            try {
                long totalChanges = 0;
                db.beginTransactionNonExclusive();
                try {
                    for (int s = 0; s < stmtCount; s++) {
                        if (in.remaining() < 4) throw new IllegalArgumentException("malformed batch");
                        int sqlLen = in.getInt();
                        if (sqlLen < 0 || sqlLen > in.remaining()) throw new IllegalArgumentException("malformed batch");
                        byte[] sqlBytes = new byte[sqlLen];
                        in.get(sqlBytes);
                        String sql = new String(sqlBytes, StandardCharsets.UTF_8);
                        List<Value> values = decodeValues(in);
                        try (SQLiteStatement stmt = db.compileStatement(sql)) {
                            bindAll(stmt, values);
                            stmt.execute();
                        }
                        totalChanges += queryLong(db, "SELECT changes()");
                    }
                    db.setTransactionSuccessful();
                } finally {
                    db.endTransaction(); // Saves it, which can still fail: the phone may be full.
                }
                call.reply(String.valueOf(totalChanges));
            } catch (Exception e) {
                if (!db.inTransaction()) undo(db);
                throw e;
            }
        });
    }

    /**
     * Runs the statements this database hasn't had yet. SQLite keeps how many it had in {@code user_version}, which a
     * rollback puts back too.
     */
    public static void migrate(Call call) {
        call.answersSoon();
        int count = call.argCount() - 1;
        enqueue(call, db -> {
            try {
                long had;
                db.beginTransactionNonExclusive();
                try {
                    had = queryLong(db, "PRAGMA user_version");
                    if (had > count) { call.fail("database is newer"); return; }
                    for (int i = (int) had; i < count; i++) {
                        try (SQLiteStatement stmt = db.compileStatement(call.arg(i + 1))) { stmt.execute(); }
                    }
                    db.execSQL("PRAGMA user_version = " + count);
                    db.setTransactionSuccessful();
                } finally {
                    db.endTransaction();
                }
                call.reply(String.valueOf(had), String.valueOf(count));
            } catch (Exception e) {
                if (!db.inTransaction()) undo(db);
                throw e;
            }
        });
    }
}
