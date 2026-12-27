import Foundation
import SQLite3

struct Entry: Identifiable, Hashable, Sendable {
    var id: Int64 = 0
    var written = Date.now
    var text = ""
    var photo = ""
    var place = ""
}

/// The same database as the Journal's, in the same place, read away from the main thread.
actor Database {
    private var db: OpaquePointer?
    private let transient = unsafeBitCast(-1, to: sqlite3_destructor_type.self)

    private func open() -> OpaquePointer? {
        if let db { return db }
        let folder = URL.applicationSupportDirectory.appending(path: "venule-db", directoryHint: .isDirectory)
        try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        guard sqlite3_open_v2(folder.appending(path: "journal.sqlite").path, &db, SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_FULLMUTEX, nil) == SQLITE_OK else { return nil }
        sqlite3_exec(db, "PRAGMA journal_mode = WAL;", nil, nil, nil)
        sqlite3_exec(db, "CREATE TABLE IF NOT EXISTS entries (id INTEGER PRIMARY KEY, written_ms INTEGER, text TEXT, photo TEXT, place TEXT)", nil, nil, nil)
        return db
    }

    func find(_ words: String) -> [Entry] {
        var query: OpaquePointer?
        guard sqlite3_prepare_v2(open(), "SELECT id, written_ms, text, photo, place FROM entries WHERE instr(lower(text), lower(?)) > 0 ORDER BY written_ms DESC", -1, &query, nil) == SQLITE_OK else { return [] }
        defer { sqlite3_finalize(query) }
        sqlite3_bind_text(query, 1, words, -1, transient)
        func text(_ column: Int32) -> String { sqlite3_column_text(query, column).map { String(cString: $0) } ?? "" }
        var found: [Entry] = []
        while sqlite3_step(query) == SQLITE_ROW {
            found.append(Entry(id: sqlite3_column_int64(query, 0), written: Date(timeIntervalSince1970: Double(sqlite3_column_int64(query, 1)) / 1000),
                               text: text(2), photo: text(3), place: text(4)))
        }
        return found
    }

    func put(_ entry: Entry) {
        var query: OpaquePointer?
        guard sqlite3_prepare_v2(open(), "INSERT OR REPLACE INTO entries (id, written_ms, text, photo, place) VALUES (?, ?, ?, ?, ?)", -1, &query, nil) == SQLITE_OK else { return }
        defer { sqlite3_finalize(query) }
        if entry.id == 0 { sqlite3_bind_null(query, 1) } else { sqlite3_bind_int64(query, 1, entry.id) }
        sqlite3_bind_int64(query, 2, Int64(entry.written.timeIntervalSince1970 * 1000))
        sqlite3_bind_text(query, 3, entry.text, -1, transient)
        sqlite3_bind_text(query, 4, entry.photo, -1, transient)
        sqlite3_bind_text(query, 5, entry.place, -1, transient)
        sqlite3_step(query)
    }

    func delete(_ id: Int64) { sqlite3_exec(open(), "DELETE FROM entries WHERE id = \(id)", nil, nil, nil) }
}
