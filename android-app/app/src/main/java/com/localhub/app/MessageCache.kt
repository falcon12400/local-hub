package com.localhub.app

import android.content.ContentValues
import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import org.json.JSONObject

/**
 * App-private, per-platform message cache. Android's app sandbox, device encryption,
 * and the manifest's disabled backup protect this first version; cache contents are
 * deliberately not shared with the pairing preference store or external storage.
 */
class MessageCache(context: Context) : SQLiteOpenHelper(context, "local-hub-message-cache.db", null, 1) {
    data class CachedPage(val items: List<Message>, val hasOlder: Boolean)
    data class Stats(val conversations: Int, val bytes: Long)

    override fun onCreate(db: SQLiteDatabase) {
        db.execSQL("""CREATE TABLE messages (
            server_id TEXT NOT NULL, conv_id TEXT NOT NULL, seq INTEGER NOT NULL,
            revision INTEGER NOT NULL, bytes INTEGER NOT NULL, json TEXT NOT NULL,
            PRIMARY KEY (server_id, conv_id, seq)
        ) WITHOUT ROWID""")
        db.execSQL("""CREATE TABLE conv_meta (
            server_id TEXT NOT NULL, conv_id TEXT NOT NULL,
            max_seq INTEGER NOT NULL DEFAULT 0, bytes INTEGER NOT NULL DEFAULT 0,
            has_older INTEGER NOT NULL DEFAULT 0, last_opened INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (server_id, conv_id)
        ) WITHOUT ROWID""")
        db.execSQL("CREATE TABLE kv (server_id TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (server_id, key)) WITHOUT ROWID")
        db.execSQL("CREATE INDEX messages_recent ON messages(server_id, conv_id, seq DESC)")
        db.execSQL("CREATE INDEX meta_lru ON conv_meta(last_opened)")
    }

    override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) = Unit

    fun loadRecent(serverId: String, convId: String, limit: Int = 80): CachedPage? = runCatching {
        val meta = readableDatabase.rawQuery(
            "SELECT has_older FROM conv_meta WHERE server_id=? AND conv_id=?", arrayOf(serverId, convId),
        ).use { if (it.moveToFirst()) it.getInt(0) != 0 else return@runCatching null }
        val items = mutableListOf<Message>()
        readableDatabase.rawQuery(
            "SELECT json FROM messages WHERE server_id=? AND conv_id=? ORDER BY seq DESC LIMIT ?",
            arrayOf(serverId, convId, limit.coerceIn(1, 200).toString()),
        ).use { cursor -> while (cursor.moveToNext()) parse(cursor.getString(0))?.let(items::add) }
        items.reverse()
        items.takeIf { it.isNotEmpty() }?.let { CachedPage(it, meta || it.size >= limit) }
    }.getOrNull()

    fun loadBefore(serverId: String, convId: String, beforeSeq: Long, limit: Int = 80): List<Message> = runCatching {
        val items = mutableListOf<Message>()
        readableDatabase.rawQuery(
            "SELECT json FROM messages WHERE server_id=? AND conv_id=? AND seq<? ORDER BY seq DESC LIMIT ?",
            arrayOf(serverId, convId, beforeSeq.toString(), limit.coerceIn(1, 200).toString()),
        ).use { cursor -> while (cursor.moveToNext()) parse(cursor.getString(0))?.let(items::add) }
        items.reversed()
    }.getOrDefault(emptyList())

    /** Returns true only when a previously stored timeline version changed and was cleared. */
    fun checkTimelineVersion(serverId: String, version: String?): Boolean {
        if (version.isNullOrBlank()) return false
        val db = writableDatabase
        db.beginTransaction()
        return try {
            val old = db.rawQuery("SELECT value FROM kv WHERE server_id=? AND key='timelineVersion'", arrayOf(serverId)).use {
                if (it.moveToFirst()) it.getString(0) else null
            }
            val changed = old != null && old != version
            if (changed) {
                db.delete("messages", "server_id=?", arrayOf(serverId))
                db.delete("conv_meta", "server_id=?", arrayOf(serverId))
            }
            db.insertWithOnConflict("kv", null, ContentValues().apply {
                put("server_id", serverId); put("key", "timelineVersion"); put("value", version)
            }, SQLiteDatabase.CONFLICT_REPLACE)
            db.setTransactionSuccessful()
            changed
        } finally { db.endTransaction() }
    }

    fun put(serverId: String, convId: String, items: List<Message>, hasOlder: Boolean? = null, opened: Boolean = false, replace: Boolean = false) {
        if (items.isEmpty() && hasOlder == null && !opened) return
        val db = writableDatabase
        db.beginTransaction()
        try {
            if (replace) db.delete("messages", "server_id=? AND conv_id=?", arrayOf(serverId, convId))
            for (item in items) {
                val prior = db.rawQuery(
                    "SELECT revision FROM messages WHERE server_id=? AND conv_id=? AND seq=?",
                    arrayOf(serverId, convId, item.seq.toString()),
                ).use { if (it.moveToFirst()) it.getLong(0) else null }
                if (prior != null && prior > item.revision) continue
                val raw = item.toCacheJson()
                db.insertWithOnConflict("messages", null, ContentValues().apply {
                    put("server_id", serverId); put("conv_id", convId); put("seq", item.seq)
                    put("revision", item.revision); put("bytes", raw.toByteArray(Charsets.UTF_8).size); put("json", raw)
                }, SQLiteDatabase.CONFLICT_REPLACE)
            }
            val totals = db.rawQuery(
                "SELECT COALESCE(MAX(seq),0), COALESCE(SUM(bytes),0) FROM messages WHERE server_id=? AND conv_id=?",
                arrayOf(serverId, convId),
            ).use { it.moveToFirst(); it.getLong(0) to it.getLong(1) }
            val oldHasOlder = db.rawQuery("SELECT has_older FROM conv_meta WHERE server_id=? AND conv_id=?", arrayOf(serverId, convId)).use {
                if (it.moveToFirst()) it.getInt(0) != 0 else false
            }
            db.insertWithOnConflict("conv_meta", null, ContentValues().apply {
                put("server_id", serverId); put("conv_id", convId); put("max_seq", totals.first); put("bytes", totals.second)
                put("has_older", if (hasOlder ?: oldHasOlder) 1 else 0)
                put("last_opened", if (opened) System.currentTimeMillis() else lastOpened(db, serverId, convId))
            }, SQLiteDatabase.CONFLICT_REPLACE)
            db.setTransactionSuccessful()
        } finally { db.endTransaction() }
        trim()
    }

    fun stats(): Stats = runCatching {
        readableDatabase.rawQuery("SELECT COUNT(*), COALESCE(SUM(bytes),0) FROM conv_meta", null).use {
            it.moveToFirst(); Stats(it.getInt(0), it.getLong(1))
        }
    }.getOrDefault(Stats(0, 0))

    fun maxSeq(serverId: String, convId: String): Long? = runCatching {
        readableDatabase.rawQuery("SELECT max_seq FROM conv_meta WHERE server_id=? AND conv_id=?", arrayOf(serverId, convId)).use {
            if (it.moveToFirst()) it.getLong(0) else null
        }
    }.getOrNull()

    fun clearAll() { writableDatabase.apply { delete("messages", null, null); delete("conv_meta", null, null); delete("kv", null, null) } }

    private fun lastOpened(db: SQLiteDatabase, serverId: String, convId: String): Long = db.rawQuery(
        "SELECT last_opened FROM conv_meta WHERE server_id=? AND conv_id=?", arrayOf(serverId, convId),
    ).use { if (it.moveToFirst()) it.getLong(0) else 0L }

    /** Keep the newest 50 messages of least-recently opened conversations before removing whole conversations. */
    private fun trim() = runCatching {
        val db = writableDatabase
        fun total() = db.rawQuery("SELECT COALESCE(SUM(bytes),0) FROM conv_meta", null).use { it.moveToFirst(); it.getLong(0) }
        var bytes = total()
        if (bytes <= LIMIT_BYTES) return@runCatching
        val metas = mutableListOf<Triple<String, String, Long>>()
        db.rawQuery("SELECT server_id, conv_id, last_opened FROM conv_meta ORDER BY last_opened ASC", null).use { c ->
            while (c.moveToNext()) metas += Triple(c.getString(0), c.getString(1), c.getLong(2))
        }
        for ((server, conv, _) in metas) {
            if (bytes <= TARGET_BYTES) break
            val cut = db.rawQuery("SELECT seq FROM messages WHERE server_id=? AND conv_id=? ORDER BY seq DESC LIMIT 1 OFFSET 49", arrayOf(server, conv)).use {
                if (it.moveToFirst()) it.getLong(0) else null
            } ?: continue
            db.delete("messages", "server_id=? AND conv_id=? AND seq<?", arrayOf(server, conv, cut.toString()))
            refreshMeta(db, server, conv, hasOlder = true)
            bytes = total()
        }
        for ((server, conv, _) in metas) {
            if (bytes <= TARGET_BYTES) break
            db.delete("messages", "server_id=? AND conv_id=?", arrayOf(server, conv))
            db.delete("conv_meta", "server_id=? AND conv_id=?", arrayOf(server, conv))
            bytes = total()
        }
    }

    private fun refreshMeta(db: SQLiteDatabase, serverId: String, convId: String, hasOlder: Boolean) {
        val totals = db.rawQuery("SELECT COALESCE(MAX(seq),0), COALESCE(SUM(bytes),0) FROM messages WHERE server_id=? AND conv_id=?", arrayOf(serverId, convId)).use {
            it.moveToFirst(); it.getLong(0) to it.getLong(1)
        }
        db.update("conv_meta", ContentValues().apply { put("max_seq", totals.first); put("bytes", totals.second); put("has_older", if (hasOlder) 1 else 0) }, "server_id=? AND conv_id=?", arrayOf(serverId, convId))
    }

    private fun parse(raw: String): Message? = runCatching { Message.from(JSONObject(raw)) }.getOrNull()

    private fun Message.toCacheJson(): String = JSONObject().apply {
        put("seq", seq); put("id", id); put("role", role); put("kind", kind); put("at", at); put("text", text)
        put("source", source); put("toolCount", toolCount); put("relayMessageId", relayMessageId); put("replySeq", replySeq)
        put("final", final); put("deliveryState", deliveryState); put("mediaId", mediaId); put("revision", revision)
        ask?.let { put("ask", it.toJson()) }
    }.toString()

    private companion object {
        const val LIMIT_BYTES = 50L * 1024 * 1024
        const val TARGET_BYTES = (LIMIT_BYTES * 0.8).toLong()
    }
}
