package com.dg.call

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.provider.CallLog
import android.telecom.PhoneAccountHandle
import android.telecom.TelecomManager
import android.telephony.PhoneStateListener
import android.telephony.TelephonyCallback
import android.telephony.TelephonyManager
import androidx.core.content.ContextCompat
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import com.getcapacitor.annotation.Permission
import org.json.JSONObject
import java.io.File
import java.util.UUID

/**
 * DG CALL native SIM calling.
 *  - permissions "phone" (CALL_PHONE + READ_PHONE_STATE) and "callLog" (READ_CALL_LOG), asked through Android's own prompt
 *  - getSims(): the phone's call-capable SIM accounts
 *  - placeCall({ number, sim }): a real cellular call through TelecomManager.placeCall(), on the chosen SIM
 *    (EXTRA_PHONE_ACCOUNT_HANDLE) or the phone's default; refused while any call is in progress (no overlapping calls)
 *  - "callState" events back to the page: placed → active (the call is up, OFFHOOK) → ended { answered, durationSec }
 *    or failed (the call never started within 15 s). answered = the call log's duration > 0 (picked up by a person or
 *    voicemail); false = never picked up (no answer / busy / declined); null = unknown (call log permission not given)
 *  - never crashes the app: every step catches its own error and reports it (reject / "error" event); the error and any
 *    crash of the app (MainActivity) are kept in a file and handed to the page once by lastError()
 */
@CapacitorPlugin(
    name = "DgCall",
    permissions = [
        Permission(alias = "phone", strings = [Manifest.permission.CALL_PHONE, Manifest.permission.READ_PHONE_STATE]),
        Permission(alias = "callLog", strings = [Manifest.permission.READ_CALL_LOG])
    ]
)
class DgCallPlugin : Plugin() {
    private val main = Handler(Looper.getMainLooper())
    private var callId: String? = null
    private var number = ""
    private var startedAt = 0L
    private var sawOffhook = false
    private var ended = true
    private var listener: Any? = null
    private var failTimer: Runnable? = null

    private fun granted(p: String) = ContextCompat.checkSelfPermission(context, p) == PackageManager.PERMISSION_GRANTED
    private val telecom: TelecomManager get() = context.getSystemService(Context.TELECOM_SERVICE) as TelecomManager
    private val tele: TelephonyManager get() = context.getSystemService(Context.TELEPHONY_SERVICE) as TelephonyManager
    private fun key(h: PhoneAccountHandle) = h.componentName.flattenToString() + "|" + h.id

    @SuppressLint("MissingPermission")
    private fun handleFor(k: String?): PhoneAccountHandle? =
        if (k.isNullOrEmpty()) null else telecom.callCapablePhoneAccounts.firstOrNull { key(it) == k }

    @SuppressLint("MissingPermission")
    @PluginMethod
    fun getSims(call: PluginCall) {
        try { sims(call) } catch (t: Throwable) { note("getSims", t); call.reject("Couldn't read the SIM list: $t", "ERROR") }
    }

    @SuppressLint("MissingPermission")
    private fun sims(call: PluginCall) {
        if (!granted(Manifest.permission.READ_PHONE_STATE)) { call.reject("Phone permission not given", "NO_PERMISSION"); return }
        val arr = JSArray()
        for (h in telecom.callCapablePhoneAccounts) {
            val o = JSObject()
            o.put("id", key(h))
            val a = try { telecom.getPhoneAccount(h) } catch (t: Throwable) { null }
            o.put("label", try { a?.label?.toString() } catch (t: Throwable) { null } ?: "SIM ${arr.length() + 1}")
            o.put("number", try { a?.address?.schemeSpecificPart } catch (t: Throwable) { null } ?: "")
            arr.put(o)
        }
        val res = JSObject()
        res.put("sims", arr)
        call.resolve(res)
    }

    @SuppressLint("MissingPermission")
    @PluginMethod
    fun placeCall(call: PluginCall) {
        try { place(call) } catch (t: Throwable) {
            note("placeCall", t); ended = true; callId = null
            call.reject("The call could not be placed: $t", "FAILED")
        }
    }

    @SuppressLint("MissingPermission")
    private fun place(call: PluginCall) {
        val num = call.getString("number")?.trim().orEmpty()
        if (num.isEmpty()) { call.reject("No number", "NO_NUMBER"); return }
        if (!granted(Manifest.permission.CALL_PHONE) || !granted(Manifest.permission.READ_PHONE_STATE)) {
            call.reject("Phone permission not given", "NO_PERMISSION"); return
        }
        val inCall = try { telecom.isInCall } catch (t: Throwable) { false }
        if (!ended || inCall) { call.reject("A call is already in progress", "BUSY"); return }
        val simKey = call.getString("sim")
        val handle = handleFor(simKey)
        if (!simKey.isNullOrEmpty() && handle == null) { call.reject("That SIM is not available", "NO_SIM"); return }
        try { startListening() } catch (t: Throwable) { note("startListening", t) }   // no call-state events → the 15 s check still ends it
        val id = UUID.randomUUID().toString()
        callId = id; number = num; startedAt = System.currentTimeMillis(); sawOffhook = false; ended = false
        val extras = Bundle()
        if (handle != null) extras.putParcelable(TelecomManager.EXTRA_PHONE_ACCOUNT_HANDLE, handle)
        try {
            telecom.placeCall(Uri.fromParts("tel", num, null), extras)
        } catch (e: Exception) {
            ended = true; callId = null
            call.reject("Android refused the call: ${e.message}", "FAILED"); return
        }
        armFail(id)
        val res = JSObject()
        res.put("callId", id)
        call.resolve(res)
        emit("placed", id, null)
    }

    private fun armFail(id: String) {
        failTimer?.let { main.removeCallbacks(it) }
        val r = Runnable {
            if (callId == id && !sawOffhook && !ended) {
                ended = true
                val o = JSObject(); o.put("reason", "The call did not start")
                emit("failed", id, o)
            }
        }
        failTimer = r
        main.postDelayed(r, 15000)
    }

    private fun onState(state: Int) {
        try { onStateSafe(state) } catch (t: Throwable) { note("onState", t) }
    }

    private fun onStateSafe(state: Int) {
        val id = callId ?: return
        if (state == TelephonyManager.CALL_STATE_OFFHOOK && !sawOffhook && !ended) {
            sawOffhook = true
            failTimer?.let { main.removeCallbacks(it) }
            emit("active", id, null)
        } else if (state == TelephonyManager.CALL_STATE_IDLE && sawOffhook && !ended) {
            ended = true
            backToApp()
            finish(id)
        }
    }

    // the call is over: read its duration from the call log (Android writes it a moment after the call ends)
    private fun finish(id: String) {
        val since = startedAt - 1500
        var tries = 0
        val r = object : Runnable {
            override fun run() {
                try { runSafe() } catch (t: Throwable) {
                    note("finish", t)
                    val o = JSObject(); o.put("durationSec", JSONObject.NULL); o.put("answered", JSONObject.NULL)
                    emit("ended", id, o)
                }
            }

            fun runSafe() {
                val d = logDuration(since)
                if (d == null && granted(Manifest.permission.READ_CALL_LOG) && tries++ < 8) { main.postDelayed(this, 700); return }
                val o = JSObject()
                o.put("durationSec", d ?: JSONObject.NULL)
                o.put("answered", if (d == null) JSONObject.NULL else d > 0)
                emit("ended", id, o)
            }
        }
        main.postDelayed(r, 600)
    }

    @SuppressLint("MissingPermission")
    private fun logDuration(since: Long): Int? {
        if (!granted(Manifest.permission.READ_CALL_LOG)) return null
        try {
            context.contentResolver.query(
                CallLog.Calls.CONTENT_URI,
                arrayOf(CallLog.Calls.DURATION, CallLog.Calls.DATE),
                "${CallLog.Calls.TYPE} = ? AND ${CallLog.Calls.DATE} >= ?",
                arrayOf(CallLog.Calls.OUTGOING_TYPE.toString(), since.toString()),
                "${CallLog.Calls.DATE} DESC"
            )?.use { c -> if (c.moveToFirst()) return c.getInt(0) }
        } catch (_: Exception) {
        }
        return null
    }

    private fun emit(state: String, id: String, extra: JSObject?) {
        try {
            val o = extra ?: JSObject()
            o.put("state", state)
            o.put("callId", id)
            o.put("number", number)
            notifyListeners("callState", o, true)
        } catch (t: Throwable) { note("emit", t) }
    }

    // the call is over: bring DG CALL back in front of the phone app (Android may decline; it usually returns by itself)
    private fun backToApp() {
        try {
            val i = Intent(context, MainActivity::class.java)
            i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_REORDER_TO_FRONT or Intent.FLAG_ACTIVITY_SINGLE_TOP)
            context.startActivity(i)
        } catch (t: Throwable) { note("backToApp", t) }
    }

    // an error kept for the page (lastError), newest last
    private fun note(where: String, t: Throwable) {
        try { File(context.filesDir, ERR_FILE).appendText("[$where] ${android.util.Log.getStackTraceString(t)}\n") } catch (_: Throwable) {}
    }

    @PluginMethod
    fun lastError(call: PluginCall) {
        try {
            val f = File(context.filesDir, ERR_FILE)
            val text = if (f.exists()) f.readText().takeLast(8000) else ""
            f.delete()
            val res = JSObject(); res.put("text", text); call.resolve(res)
        } catch (t: Throwable) { val res = JSObject(); res.put("text", ""); call.resolve(res) }
    }

    companion object { const val ERR_FILE = "dgcall-error.txt" }

    @SuppressLint("MissingPermission")
    private fun startListening() {
        if (listener != null) return
        if (Build.VERSION.SDK_INT >= 31) {
            val cb = object : TelephonyCallback(), TelephonyCallback.CallStateListener {
                override fun onCallStateChanged(state: Int) { main.post { onState(state) } }
            }
            tele.registerTelephonyCallback(context.mainExecutor, cb)
            listener = cb
        } else {
            listenOld()
        }
    }

    @Suppress("DEPRECATION")
    private fun listenOld() {
        val l = object : PhoneStateListener() {
            @Deprecated("Deprecated in Java")
            override fun onCallStateChanged(state: Int, phoneNumber: String?) { onState(state) }
        }
        tele.listen(l, PhoneStateListener.LISTEN_CALL_STATE)
        listener = l
    }

    @Suppress("DEPRECATION")
    override fun handleOnDestroy() {
        val l = listener ?: return
        if (Build.VERSION.SDK_INT >= 31 && l is TelephonyCallback) tele.unregisterTelephonyCallback(l)
        else if (l is PhoneStateListener) tele.listen(l, PhoneStateListener.LISTEN_NONE)
        listener = null
    }
}
