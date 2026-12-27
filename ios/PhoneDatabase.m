// SQLite database via system libsqlite3, one serial queue per database. Wire format: framework/core/database.blood.
#import "PhoneFiles.h"
#import "PhoneServices.h"
#import <sqlite3.h>
#import <string.h>

// ---- Binary wire helpers ------------------------------------------------------------------------

static BOOL readU8(const uint8_t *buf, size_t len, size_t *at, uint8_t *out) {
    if (*at + 1 > len) return NO;
    *out = buf[(*at)++];
    return YES;
}

static BOOL readU32(const uint8_t *buf, size_t len, size_t *at, uint32_t *out) {
    if (*at + 4 > len) return NO;
    uint32_t v = 0;
    memcpy(&v, buf + *at, 4);
    *out = CFSwapInt32LittleToHost(v);
    *at += 4;
    return YES;
}

static BOOL readU64(const uint8_t *buf, size_t len, size_t *at, uint64_t *out) {
    if (*at + 8 > len) return NO;
    uint64_t v = 0;
    memcpy(&v, buf + *at, 8);
    *out = CFSwapInt64LittleToHost(v);
    *at += 8;
    return YES;
}

static void writeU8(NSMutableData *out, uint8_t v) { [out appendBytes:&v length:1]; }

static void writeU32(NSMutableData *out, uint32_t v) {
    uint32_t le = CFSwapInt32HostToLittle(v);
    [out appendBytes:&le length:4];
}

static void writeU64(NSMutableData *out, uint64_t v) {
    uint64_t le = CFSwapInt64HostToLittle(v);
    [out appendBytes:&le length:8];
}

static BOOL bindValues(sqlite3_stmt *stmt, const uint8_t *buf, size_t len, size_t *at, NSString **errOut) {
    uint32_t count = 0;
    if (!readU32(buf, len, at, &count)) { *errOut = @"malformed parameters"; return NO; }
    for (uint32_t i = 1; i <= count; i++) {
        uint8_t tag = 0;
        if (!readU8(buf, len, at, &tag)) { *errOut = @"malformed parameters"; return NO; }
        int rc = SQLITE_OK;
        if (tag == 0) {
            rc = sqlite3_bind_null(stmt, (int)i);
        } else if (tag == 1) {
            uint64_t bits = 0;
            if (!readU64(buf, len, at, &bits)) { *errOut = @"malformed parameters"; return NO; }
            rc = sqlite3_bind_int64(stmt, (int)i, (sqlite3_int64)bits);
        } else if (tag == 2) {
            uint64_t bits = 0;
            if (!readU64(buf, len, at, &bits)) { *errOut = @"malformed parameters"; return NO; }
            double d = 0.0;
            memcpy(&d, &bits, 8);
            rc = sqlite3_bind_double(stmt, (int)i, d);
        } else if (tag == 3) {
            uint32_t size = 0;
            if (!readU32(buf, len, at, &size) || *at + size > len) { *errOut = @"malformed parameters"; return NO; }
            rc = sqlite3_bind_text(stmt, (int)i, (const char *)(buf + *at), (int)size, SQLITE_TRANSIENT);
            *at += size;
        } else if (tag == 4) {
            uint32_t size = 0;
            if (!readU32(buf, len, at, &size) || *at + size > len) { *errOut = @"malformed parameters"; return NO; }
            // SQLite treats a NULL pointer with length 0 as SQL NULL; pass "" for an empty BLOB.
            const void *ptr = size > 0 ? (const void *)(buf + *at) : (const void *)"";
            rc = sqlite3_bind_blob(stmt, (int)i, ptr, (int)size, SQLITE_TRANSIENT);
            *at += size;
        } else {
            *errOut = @"unknown parameter type";
            return NO;
        }
        if (rc != SQLITE_OK) {
            *errOut = [NSString stringWithUTF8String:sqlite3_errmsg(sqlite3_db_handle(stmt))] ?: @"bind failed";
            return NO;
        }
    }
    return YES;
}

static NSString *const Damaged = @"database damaged";

static NSString *sqliteError(sqlite3 *db) {
    const char *msg = sqlite3_errmsg(db);
    return msg ? [NSString stringWithUTF8String:msg] : @"sqlite error";
}

// ---- Per-database serial handle -----------------------------------------------------------------

@interface VenuleDb : NSObject
@property(nonatomic) sqlite3 *db;
@property(nonatomic, strong) dispatch_queue_t queue;
@property(nonatomic, copy) NSString *path; // Nil for one in memory, and for a copy that was set aside before.
@property(nonatomic) BOOL damaged;
@end
@implementation VenuleDb
/// Undoes an open transaction as well.
- (void)close {
    if (_db) sqlite3_close_v2(_db);
    _db = NULL;
}

/// Whether the last thing SQLite did failed because the file is broken.
- (BOOL)foundDamage {
    int code = sqlite3_errcode(_db) & 0xff;
    return _path && (code == SQLITE_CORRUPT || code == SQLITE_NOTADB);
}

/// Moves a damaged database away, where it can still be opened to read what is left, and closes this one.
- (void)setAside {
    _damaged = YES;
    [self close];
    NSFileManager *files = NSFileManager.defaultManager;
    NSString *name = [_path.stringByDeletingPathExtension stringByAppendingString:@".damaged"];
    if ([files fileExistsAtPath:[name stringByAppendingString:@".sqlite"]])
        name = [name stringByAppendingFormat:@"-%lld", (long long)(NSDate.date.timeIntervalSince1970 * 1000)];
    for (NSString *part in @[@"", @"-journal", @"-wal", @"-shm"])
        [files moveItemAtPath:[_path stringByAppendingString:part] toPath:[NSString stringWithFormat:@"%@.sqlite%@", name, part] error:nil];
}

/// Fails with what SQLite last said.
- (void)fail:(PhoneCall *)call {
    NSString *reason = sqliteError(_db);
    if (self.foundDamage) [self setAside];
    [call failWithReason:_damaged ? Damaged : reason];
}

- (BOOL)canWork:(PhoneCall *)call {
    if (!_db) [call failWithReason:_damaged ? Damaged : @"database closed"];
    return _db != NULL;
}
@end

/// The databases of an app that was opened again, until they are closed. Main thread only.
static dispatch_group_t closing;

static NSMutableDictionary<NSNumber *, VenuleDb *> *openDbs(void) {
    static NSMutableDictionary<NSNumber *, VenuleDb *> *map;
    static dispatch_once_t once;
    dispatch_once(&once, ^{ map = [NSMutableDictionary dictionary]; });
    return map;
}

static uint32_t g_nextDbId = 0;

static NSURL *dbDirectory(void) {
    NSFileManager *fm = NSFileManager.defaultManager;
    NSURL *support = [fm URLForDirectory:NSApplicationSupportDirectory inDomain:NSUserDomainMask
        appropriateForURL:nil create:YES error:nil];
    NSURL *dir = [support URLByAppendingPathComponent:@"venule-db" isDirectory:YES];
    [fm createDirectoryAtURL:dir withIntermediateDirectories:YES attributes:nil error:nil];
    return dir;
}

static VenuleDb *lookupDb(PhoneCall *call) {
    uint32_t dbId = (uint32_t)[call arg:0].longLongValue;
    VenuleDb *entry = openDbs()[@(dbId)];
    if (!entry) [call failWithReason:@"database not open"];
    return entry;
}

static void handleDbOpen(PhoneCall *call) {
    NSString *name = [call arg:0];
    BOOL inMemory = [name isEqualToString:@":memory:"];
    if (!inMemory && !PhoneValidFileName(name)) {
        [call failWithReason:@"invalid database name"];
        return;
    }
    NSString *path = inMemory
        ? @":memory:"
        : [dbDirectory() URLByAppendingPathComponent:[name stringByAppendingString:@".sqlite"] isDirectory:NO].path;
    uint32_t dbId = ++g_nextDbId;
    NSString *qLabel = [NSString stringWithFormat:@"venule.db.%u", dbId];
    VenuleDb *entry = [[VenuleDb alloc] init];
    entry.queue = dispatch_queue_create(qLabel.UTF8String, DISPATCH_QUEUE_SERIAL);
    if (!inMemory && ![name containsString:@".damaged"]) entry.path = path;
    openDbs()[@(dbId)] = entry;
    dispatch_group_t before = closing;

    dispatch_async(entry.queue, ^{
        if (before) dispatch_group_wait(before, dispatch_time(DISPATCH_TIME_NOW, 5 * NSEC_PER_SEC));
        sqlite3 *handle = NULL;
        int rc = sqlite3_open_v2(path.UTF8String, &handle,
            SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_FULLMUTEX, NULL);
        if (rc != SQLITE_OK || !handle) {
            NSString *msg = handle ? sqliteError(handle) : @"could not open database";
            if (handle) sqlite3_close(handle);
            dispatch_async(dispatch_get_main_queue(), ^{
                [openDbs() removeObjectForKey:@(dbId)];
                [call failWithReason:msg];
            });
            return;
        }
        sqlite3_busy_timeout(handle, 5000);
        sqlite3_exec(handle, "PRAGMA foreign_keys = ON;", NULL, NULL, NULL);
        if (!inMemory) sqlite3_exec(handle, "PRAGMA journal_mode = WAL;", NULL, NULL, NULL);
        entry.db = handle;
        // Notices most damage now, and not with the first write.
        if (sqlite3_exec(handle, "SELECT count(*) FROM sqlite_master;", NULL, NULL, NULL) != SQLITE_OK) {
            [entry fail:call];
            [entry close];
            dispatch_async(dispatch_get_main_queue(), ^{ [openDbs() removeObjectForKey:@(dbId)]; });
            return;
        }
        [call replyWithValues:@[@(dbId).stringValue] body:nil];
    });
}

static void handleDbClose(PhoneCall *call) {
    uint32_t dbId = (uint32_t)[call arg:0].longLongValue;
    VenuleDb *entry = openDbs()[@(dbId)];
    if (!entry) { [call failWithReason:@"database not open"]; return; }
    [openDbs() removeObjectForKey:@(dbId)];
    dispatch_async(entry.queue, ^{
        [entry close];
        [call replyWithValues:@[] body:nil];
    });
}

static void handleDbRun(PhoneCall *call) {
    VenuleDb *entry = lookupDb(call);
    if (!entry) return;
    NSString *sql = [call arg:1];
    NSData *body = call.body ?: [NSData data];
    dispatch_async(entry.queue, ^{
        if (![entry canWork:call]) return;
        sqlite3_stmt *stmt = NULL;
        if (sqlite3_prepare_v2(entry.db, sql.UTF8String, -1, &stmt, NULL) != SQLITE_OK) {
            [entry fail:call];
            return;
        }
        size_t at = 0;
        NSString *bindErr = nil;
        if (body.length > 0 && !bindValues(stmt, body.bytes, body.length, &at, &bindErr)) {
            sqlite3_finalize(stmt);
            [call failWithReason:bindErr];
            return;
        }
        int rc;
        do { rc = sqlite3_step(stmt); } while (rc == SQLITE_ROW);
        sqlite3_finalize(stmt);
        if (rc != SQLITE_DONE) {
            [entry fail:call];
            return;
        }
        long long changes = (long long)sqlite3_changes(entry.db);
        long long rowid = (long long)sqlite3_last_insert_rowid(entry.db);
        [call replyWithValues:@[@(changes).stringValue, @(rowid).stringValue] body:nil];
    });
}

static void handleDbQuery(PhoneCall *call) {
    VenuleDb *entry = lookupDb(call);
    if (!entry) return;
    NSString *sql = [call arg:1];
    NSData *body = call.body ?: [NSData data];
    dispatch_async(entry.queue, ^{
        if (![entry canWork:call]) return;
        sqlite3_stmt *stmt = NULL;
        if (sqlite3_prepare_v2(entry.db, sql.UTF8String, -1, &stmt, NULL) != SQLITE_OK) {
            [entry fail:call];
            return;
        }
        size_t at = 0;
        NSString *bindErr = nil;
        if (body.length > 0 && !bindValues(stmt, body.bytes, body.length, &at, &bindErr)) {
            sqlite3_finalize(stmt);
            [call failWithReason:bindErr];
            return;
        }
        int cols = sqlite3_column_count(stmt);
        NSMutableArray<NSString *> *colNames = [NSMutableArray arrayWithCapacity:(NSUInteger)cols];
        for (int c = 0; c < cols; c++) {
            const char *cname = sqlite3_column_name(stmt, c);
            [colNames addObject:cname ? [NSString stringWithUTF8String:cname] : @""];
        }
        NSMutableData *out = [NSMutableData data];
        writeU32(out, 0); // row_count placeholder
        writeU32(out, (uint32_t)cols);
        uint32_t rowCount = 0;
        int rc;
        while ((rc = sqlite3_step(stmt)) == SQLITE_ROW) {
            rowCount++;
            for (int c = 0; c < cols; c++) {
                int type = sqlite3_column_type(stmt, c);
                if (type == SQLITE_NULL) {
                    writeU8(out, 0);
                } else if (type == SQLITE_INTEGER) {
                    writeU8(out, 1);
                    writeU64(out, (uint64_t)sqlite3_column_int64(stmt, c));
                } else if (type == SQLITE_FLOAT) {
                    writeU8(out, 2);
                    double d = sqlite3_column_double(stmt, c);
                    uint64_t bits = 0;
                    memcpy(&bits, &d, 8);
                    writeU64(out, bits);
                } else if (type == SQLITE_TEXT) {
                    writeU8(out, 3);
                    const void *txt = sqlite3_column_text(stmt, c);
                    int n = sqlite3_column_bytes(stmt, c);
                    writeU32(out, (uint32_t)n);
                    if (n > 0 && txt) [out appendBytes:txt length:(NSUInteger)n];
                } else {
                    writeU8(out, 4);
                    const void *blob = sqlite3_column_blob(stmt, c);
                    int n = sqlite3_column_bytes(stmt, c);
                    writeU32(out, (uint32_t)n);
                    if (n > 0 && blob) [out appendBytes:blob length:(NSUInteger)n];
                }
            }
        }
        sqlite3_finalize(stmt);
        if (rc != SQLITE_DONE) {
            [entry fail:call];
            return;
        }
        uint32_t countLE = CFSwapInt32HostToLittle(rowCount);
        [out replaceBytesInRange:NSMakeRange(0, 4) withBytes:&countLE];
        [call replyWithValues:colNames body:out];
    });
}

static void handleDbBatch(PhoneCall *call) {
    VenuleDb *entry = lookupDb(call);
    if (!entry) return;
    NSData *body = call.body ?: [NSData data];
    dispatch_async(entry.queue, ^{
        if (![entry canWork:call]) return;
        const uint8_t *buf = body.bytes;
        size_t len = body.length, at = 0;
        uint32_t stmtCount = 0;
        if (!readU32(buf, len, &at, &stmtCount)) { [call failWithReason:@"malformed batch"]; return; }

        if (sqlite3_exec(entry.db, "BEGIN IMMEDIATE;", NULL, NULL, NULL) != SQLITE_OK) {
            [entry fail:call];
            return;
        }
        long long totalChanges = 0;
        NSString *errMsg = nil;
        for (uint32_t s = 0; s < stmtCount; s++) {
            uint32_t sqlLen = 0;
            if (!readU32(buf, len, &at, &sqlLen) || at + sqlLen > len) { errMsg = @"malformed batch"; break; }
            NSString *sql = [[NSString alloc] initWithBytes:buf + at length:sqlLen encoding:NSUTF8StringEncoding];
            at += sqlLen;
            if (!sql) { errMsg = @"invalid sql encoding"; break; }

            sqlite3_stmt *stmt = NULL;
            if (sqlite3_prepare_v2(entry.db, sql.UTF8String, -1, &stmt, NULL) != SQLITE_OK) {
                errMsg = sqliteError(entry.db);
                break;
            }
            if (!bindValues(stmt, buf, len, &at, &errMsg)) {
                sqlite3_finalize(stmt);
                break;
            }
            int rc;
            do { rc = sqlite3_step(stmt); } while (rc == SQLITE_ROW);
            sqlite3_finalize(stmt);
            if (rc != SQLITE_DONE) { errMsg = sqliteError(entry.db); break; }
            totalChanges += sqlite3_changes(entry.db);
        }
        if (!errMsg && sqlite3_exec(entry.db, "COMMIT;", NULL, NULL, NULL) != SQLITE_OK) errMsg = sqliteError(entry.db);
        if (errMsg) {
            if (entry.foundDamage) [entry setAside]; // That undoes it too.
            else sqlite3_exec(entry.db, "ROLLBACK;", NULL, NULL, NULL);
            [call failWithReason:entry.damaged ? Damaged : errMsg];
            return;
        }
        [call replyWithValues:@[@(totalChanges).stringValue] body:nil];
    });
}

/// Runs the statements this database hasn't had yet. SQLite keeps how many it had in `user_version`, which a rollback
/// puts back too.
static void handleDbMigrate(PhoneCall *call) {
    VenuleDb *entry = lookupDb(call);
    if (!entry) return;
    NSUInteger count = call.args.count - 1;
    NSArray<NSString *> *steps = [call.args subarrayWithRange:NSMakeRange(1, count)];
    dispatch_async(entry.queue, ^{
        if (![entry canWork:call]) return;
        if (sqlite3_exec(entry.db, "BEGIN IMMEDIATE;", NULL, NULL, NULL) != SQLITE_OK) { [entry fail:call]; return; }
        long long had = -1;
        sqlite3_stmt *ask = NULL;
        if (sqlite3_prepare_v2(entry.db, "PRAGMA user_version", -1, &ask, NULL) == SQLITE_OK && sqlite3_step(ask) == SQLITE_ROW)
            had = sqlite3_column_int64(ask, 0);
        NSString *problem = had < 0 ? sqliteError(entry.db) : had > (long long)count ? @"database is newer" : nil;
        sqlite3_finalize(ask);
        for (NSUInteger i = (NSUInteger)MAX(had, 0); !problem && i < count; i++)
            if (sqlite3_exec(entry.db, steps[i].UTF8String, NULL, NULL, NULL) != SQLITE_OK) problem = sqliteError(entry.db);
        NSString *mark = [NSString stringWithFormat:@"PRAGMA user_version = %lu;", (unsigned long)count];
        if (!problem && (sqlite3_exec(entry.db, mark.UTF8String, NULL, NULL, NULL) != SQLITE_OK
                || sqlite3_exec(entry.db, "COMMIT;", NULL, NULL, NULL) != SQLITE_OK)) problem = sqliteError(entry.db);
        if (problem) {
            if (entry.foundDamage) [entry setAside];
            else sqlite3_exec(entry.db, "ROLLBACK;", NULL, NULL, NULL);
            [call failWithReason:entry.damaged ? Damaged : problem];
            return;
        }
        [call replyWithValues:@[@(had).stringValue, @(count).stringValue] body:nil];
    });
}

static void closeAll(void) {
    if (!openDbs().count) return;
    closing = dispatch_group_create();
    for (VenuleDb *entry in openDbs().allValues) dispatch_group_async(closing, entry.queue, ^{ [entry close]; });
    [openDbs() removeAllObjects];
}

__attribute__((constructor)) static void registerDatabaseServices(void) {
    PhoneAtClose(^{ closeAll(); });
    [NSNotificationCenter.defaultCenter addObserverForName:UIApplicationWillTerminateNotification
                                                    object:nil
                                                     queue:NSOperationQueue.mainQueue
                                                usingBlock:^(NSNotification *note) {
        (void)note;
        closeAll();
        if (closing) dispatch_group_wait(closing, DISPATCH_TIME_FOREVER);
    }];
    PhoneRegister(@"database.open", ^(PhoneCall *call) { call.answersSoon = YES; handleDbOpen(call); });
    PhoneRegister(@"database.close", ^(PhoneCall *call) { call.answersSoon = YES; handleDbClose(call); });
    PhoneRegister(@"database.run", ^(PhoneCall *call) { call.answersSoon = YES; handleDbRun(call); });
    PhoneRegister(@"database.query", ^(PhoneCall *call) { call.answersSoon = YES; handleDbQuery(call); });
    PhoneRegister(@"database.batch", ^(PhoneCall *call) { call.answersSoon = YES; handleDbBatch(call); });
    PhoneRegister(@"database.migrate", ^(PhoneCall *call) { call.answersSoon = YES; handleDbMigrate(call); });
}
