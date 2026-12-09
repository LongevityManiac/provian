package expo.modules.provianmailbox

import android.app.job.JobInfo
import android.app.job.JobParameters
import android.app.job.JobScheduler
import android.app.job.JobService
import android.content.ComponentName
import android.content.Context
import android.os.Handler
import android.os.Looper
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.util.UUID

private object MailboxProcessing {
  const val JOB_ID = 0x50456d
  private val main = Handler(Looper.getMainLooper())
  var onRun: ((String) -> Unit)? = null
  var onExpire: ((String) -> Unit)? = null
  var active: Active? = null

  data class Active(val id: String, val service: JobService, val params: JobParameters)

  fun onMain(work: () -> Unit) { main.post { work() } }

  fun schedule(context: Context, retry: Boolean) {
    val scheduler = context.getSystemService(JobScheduler::class.java)
    if (scheduler.getPendingJob(JOB_ID) != null) return
    val delayMs = if (retry) 15L * 60_000 else 24L * 60 * 60_000
    val job = JobInfo.Builder(JOB_ID, ComponentName(context, MailboxProcessingService::class.java))
      .setMinimumLatency(delayMs)
      .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
      .setRequiresCharging(true)
      .setBackoffCriteria(15L * 60_000, JobInfo.BACKOFF_POLICY_EXPONENTIAL)
      .build()
    scheduler.schedule(job)
  }

  fun finish(id: String, complete: Boolean) {
    val current = active ?: return
    if (current.id != id) return
    active = null
    current.service.jobFinished(current.params, !complete)
    if (complete) onMain { schedule(current.service.applicationContext, false) }
  }
}

class MailboxProcessingService : JobService() {
  override fun onStartJob(params: JobParameters): Boolean {
    val run = MailboxProcessing.onRun
    if (run == null || MailboxProcessing.active != null) {
      MailboxProcessing.onMain { jobFinished(params, true) }
      return true
    }
    val id = UUID.randomUUID().toString()
    MailboxProcessing.active = MailboxProcessing.Active(id, this, params)
    run(id)
    return true
  }

  override fun onStopJob(params: JobParameters): Boolean {
    val current = MailboxProcessing.active
    if (current != null && current.params == params) {
      MailboxProcessing.active = null
      MailboxProcessing.onExpire?.invoke(current.id)
    }
    return true
  }
}

class ProvianMailboxBackgroundModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("ProvianMailboxBackground")
    Events("run", "expire")
    OnStartObserving("run") {
      MailboxProcessing.onMain { MailboxProcessing.onRun = { id -> sendEvent("run", mapOf("id" to id)) } }
    }
    OnStartObserving("expire") {
      MailboxProcessing.onMain { MailboxProcessing.onExpire = { id -> sendEvent("expire", mapOf("id" to id)) } }
    }
    OnStopObserving("run") { MailboxProcessing.onMain { MailboxProcessing.onRun = null } }
    OnStopObserving("expire") { MailboxProcessing.onMain { MailboxProcessing.onExpire = null } }

    AsyncFunction("schedule") { retry: Boolean ->
      val context = appContext.reactContext?.applicationContext
      if (context != null) MailboxProcessing.onMain { MailboxProcessing.schedule(context, retry) }
    }
    AsyncFunction("finish") { id: String, complete: Boolean ->
      MailboxProcessing.onMain { MailboxProcessing.finish(id, complete) }
    }
    AsyncFunction("cancel") {
      val context = appContext.reactContext?.applicationContext
      if (context != null) MailboxProcessing.onMain {
        context.getSystemService(JobScheduler::class.java).cancel(MailboxProcessing.JOB_ID)
      }
    }
  }
}
