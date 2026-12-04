package expo.modules.t3nativecontrols

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import com.facebook.react.HeadlessJsTaskService
import com.facebook.react.bridge.Arguments
import com.facebook.react.jstasks.HeadlessJsTaskConfig

class MobileLinkSyncService : HeadlessJsTaskService() {
  private var session: String? = null

  private fun buildSyncNotification(): Notification {
    val channelId = "mobilelink-background-sync"
    val manager = getSystemService(NotificationManager::class.java)
    val title = getString(R.string.mobilelink_sync_title)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      manager.createNotificationChannel(NotificationChannel(channelId, title, NotificationManager.IMPORTANCE_LOW).apply {
        setSound(null, null)
        enableVibration(false)
        setShowBadge(false)
        lockscreenVisibility = Notification.VISIBILITY_SECRET
      })
    }
    val notification = NotificationCompat.Builder(this, channelId)
      .setSmallIcon(android.R.drawable.stat_notify_sync_noanim)
      .setContentTitle(title)
      .setOngoing(true)
      .setOnlyAlertOnce(true)
      .setSilent(true)
      .setVisibility(NotificationCompat.VISIBILITY_SECRET)
      .setPriority(NotificationCompat.PRIORITY_LOW)
      .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
    packageManager.getLaunchIntentForPackage(packageName)?.let {
      notification.setContentIntent(PendingIntent.getActivity(this, 0, it, PendingIntent.FLAG_IMMUTABLE))
    }
    return notification.build()
  }

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    val id = intent?.getStringExtra("session")
    if (id == null) {
      if (session == null) {
        try {
          ServiceCompat.startForeground(this, 7316, buildSyncNotification(), ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
        } catch (_: IllegalStateException) {
        } catch (_: SecurityException) {
        }
      }
      stopSelf(startId)
      return START_NOT_STICKY
    }
    if (session == id) return START_NOT_STICKY
    session = id
    try {
      ServiceCompat.startForeground(this, 7316, buildSyncNotification(), ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
      startTask(HeadlessJsTaskConfig("MobileLinkBackgroundSync", Arguments.createMap().apply {
        putString("session", id)
      }, 0, true))
    } catch (denied: IllegalStateException) {
      // Android can revoke foreground-start eligibility between the activity and service callbacks.
      stopSelf(startId)
    } catch (denied: SecurityException) {
      stopSelf(startId)
    }
    return START_NOT_STICKY
  }

  override fun onTimeout(startId: Int, fgsType: Int) {
    stopSelf(startId)
  }

  override fun onDestroy() {
    reactContext?.emitDeviceEvent("mobilelinkSyncStopped", session)
    ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
    super.onDestroy()
  }
}
