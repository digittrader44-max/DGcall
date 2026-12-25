package com.dg.call

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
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
        if (!granted(Manifest.permission.READ_PHONE_STATE)) { call.reject("Phone permission not given", "NO_PERMISSION"); return }
        val arr = JSArray()
        for (h in telecom.callCapablePhoneAccounts) {
            val a = telecom.getPhoneAccount(h)
            val o = JSObject()
            o.put("id", key(h))
            o.put("label", a?.label?.toString() ?: "SIM")
            o.put("number", a?.address?.schemeSpecificPart ?: "")
            arr.put(o)
        }
        val res = JSObject()
        res.put("sims", arr)
        call.resolve(res)
    }

    @SuppressLint("MissingPermission")
    @PluginMethod
    fun placeCall(call: PluginCall) {
        val num = call.getString("number")?.trim().orEmpty()
        if (num.isEmpty()) { call.reject("No number", "NO_NUMBER"); return }
        if (!granted(Manifest.permission.CALL_PHONE) || !granted(Manifest.permission.READ_PHONE_STATE)) {
            call.reject("Phone permission not given", "NO_PERMISSION"); return
        }
        if (!ended || telecom.isInCall) { call.reject("A call is already in progress", "BUSY"); return }
        val simKey = call.getString("sim")
        val handle = handleFor(simKey)
        if (!simKey.isNullOrEmpty() && handle == null) { call.reject("That SIM is not available", "NO_SIM"); return }
        startListening()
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
        val id = callId ?: return
        if (state == TelephonyManager.CALL_STATE_OFFHOOK && !sawOffhook && !ended) {
            sawOffhook = true
            failTimer?.let { main.removeCallbacks(it) }
            emit("active", id, null)
        } else if (state == TelephonyManager.CALL_STATE_IDLE && sawOffhook && !ended) {
            ended = true
            finish(id)
        }
    }

    // the call is over: read its duration from the call log (Android writes it a moment after the call ends)
    private fun finish(id: String) {
        val since = startedAt - 1500
        var tries = 0
        val r = object : Runnable {
            override fun run() {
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
        val o = extra ?: JSObject()
        o.put("state", state)
        o.put("callId", id)
        o.put("number", number)
        notifyListeners("callState", o, true)
    }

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
