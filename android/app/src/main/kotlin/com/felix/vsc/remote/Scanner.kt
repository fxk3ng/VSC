package com.felix.vsc.remote

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.ImageFormat
import android.hardware.camera2.CameraAccessException
import android.hardware.camera2.CameraCaptureSession
import android.hardware.camera2.CameraCharacteristics
import android.hardware.camera2.CameraDevice
import android.hardware.camera2.CameraManager
import android.hardware.camera2.CaptureRequest
import android.media.ImageReader
import android.os.Handler
import android.os.HandlerThread
import android.os.Looper
import android.view.SurfaceHolder
import android.view.SurfaceView
import android.widget.FrameLayout
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.viewinterop.AndroidView
import com.google.zxing.BarcodeFormat
import com.google.zxing.BinaryBitmap
import com.google.zxing.DecodeHintType
import com.google.zxing.LuminanceSource
import com.google.zxing.PlanarYUVLuminanceSource
import com.google.zxing.ReaderException
import com.google.zxing.common.HybridBinarizer
import com.google.zxing.qrcode.QRCodeReader

// The text of a QR code in the brightness of a picture, or null. Also for light codes on a dark ground.
fun codeIn(light: ByteArray, row: Int, width: Int, height: Int): String? {
    val hints = mapOf(DecodeHintType.POSSIBLE_FORMATS to listOf(BarcodeFormat.QR_CODE), DecodeHintType.TRY_HARDER to true)
    fun read(from: LuminanceSource) = try { QRCodeReader().decode(BinaryBitmap(HybridBinarizer(from)), hints).text } catch (_: ReaderException) { null }
    val source = PlanarYUVLuminanceSource(light, row, height, 0, 0, width, height, false)
    return read(source) ?: read(source.invert())
}

// The camera at the back, with everything it sees tried for a code. Nothing is stored.
@Composable fun Scanner(modifier: Modifier, onCode: (String) -> Unit) = AndroidView(::CameraView, modifier, onRelease = { it.close() }) { it.onCode = onCode }

private class CameraView(context: Context) : FrameLayout(context), SurfaceHolder.Callback {
    var onCode: (String) -> Unit = {}
    private val manager = context.getSystemService(CameraManager::class.java)
    private val thread = HandlerThread("camera").apply { start() }
    private val work = Handler(thread.looper); private val main = Handler(Looper.getMainLooper())
    private var device: CameraDevice? = null
    private var closed = false
    private var last = ""; private var lastAt = 0L
    // Null: none is there, or it is broken. The link can still be pasted.
    private val id = try { manager.cameraIdList.let { ids -> ids.find { manager.getCameraCharacteristics(it).get(CameraCharacteristics.LENS_FACING) == CameraCharacteristics.LENS_FACING_BACK } ?: ids.firstOrNull() } } catch (_: CameraAccessException) { null }
    private val info = try { id?.let { manager.getCameraCharacteristics(it) } } catch (_: CameraAccessException) { null }
    // Enough to read a code from a hand's length, small enough to try all pictures.
    private val size = info?.get(CameraCharacteristics.SCALER_STREAM_CONFIGURATION_MAP)?.getOutputSizes(ImageFormat.YUV_420_888)?.filter { it.width <= 1280 && it.height <= 960 }?.maxByOrNull { it.width * it.height }
    private val reader = size?.let { ImageReader.newInstance(it.width, it.height, ImageFormat.YUV_420_888, 2) }
    private val surface = SurfaceView(context)

    init {
        reader?.setOnImageAvailableListener({ r ->
            r.acquireLatestImage()?.use { image ->
                val plane = image.planes[0]; val bytes = ByteArray(plane.buffer.remaining()).also { plane.buffer.get(it) }
                if (bytes.size >= plane.rowStride * (image.height - 1) + image.width) codeIn(bytes.copyOf(plane.rowStride * image.height), plane.rowStride, image.width, image.height)?.let(::found)
            }
        }, work)
        size?.let { surface.holder.setFixedSize(it.width, it.height) }
        surface.holder.addCallback(this); addView(surface)
        clipChildren = true
    }

    // The same one again only after a moment.
    private fun found(text: String) = main.post { val now = System.currentTimeMillis(); if (!closed && (text != last || now - lastAt > 2000)) { last = text; lastAt = now; onCode(text) } }

    // The picture fills the square, and what is too much of it is cut off.
    override fun onLayout(changed: Boolean, l: Int, t: Int, r: Int, b: Int) {
        val w = r - l; val h = b - t; val s = size ?: return
        val turned = ((info?.get(CameraCharacteristics.SENSOR_ORIENTATION) ?: 90) - (display?.rotation ?: 0) * 90 + 360) % 180 == 90
        val ratio = if (turned) s.height.toFloat() / s.width else s.width.toFloat() / s.height
        val (vw, vh) = if (ratio > w.toFloat() / h) (h * ratio).toInt() to h else w to (w / ratio).toInt()
        surface.layout((w - vw) / 2, (h - vh) / 2, (w + vw) / 2, (h + vh) / 2)
    }

    @SuppressLint("MissingPermission")                                // PairPage asks first
    override fun surfaceCreated(holder: SurfaceHolder) {
        if (id == null || reader == null || closed) return
        try {
            manager.openCamera(id, object : CameraDevice.StateCallback() {
                override fun onOpened(camera: CameraDevice) { if (closed) return camera.close(); device = camera; show(camera, holder) }
                override fun onDisconnected(camera: CameraDevice) = camera.close()
                override fun onError(camera: CameraDevice, error: Int) = camera.close()
            }, work)
        } catch (_: CameraAccessException) { } catch (_: SecurityException) { }
    }

    @Suppress("DEPRECATION")                                          // the newer way needs Android 9
    private fun show(camera: CameraDevice, holder: SurfaceHolder) = try {
        camera.createCaptureSession(listOf(holder.surface, reader!!.surface), object : CameraCaptureSession.StateCallback() {
            override fun onConfigured(session: CameraCaptureSession) {
                try {
                    session.setRepeatingRequest(camera.createCaptureRequest(CameraDevice.TEMPLATE_PREVIEW).apply {
                        addTarget(holder.surface); addTarget(reader.surface)
                        set(CaptureRequest.CONTROL_AF_MODE, CaptureRequest.CONTROL_AF_MODE_CONTINUOUS_PICTURE)
                    }.build(), null, work)
                } catch (_: CameraAccessException) { } catch (_: IllegalStateException) { }          // closed meanwhile
            }
            override fun onConfigureFailed(session: CameraCaptureSession) = Unit
        }, work)
    } catch (_: CameraAccessException) { } catch (_: IllegalArgumentException) { } catch (_: IllegalStateException) { }

    override fun surfaceChanged(holder: SurfaceHolder, format: Int, width: Int, height: Int) = Unit
    override fun surfaceDestroyed(holder: SurfaceHolder) { work.post { device?.close(); device = null } }
    fun close() { closed = true; work.post { device?.close(); device = null; reader?.close(); thread.quitSafely() } }
}
