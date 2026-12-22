package com.oshri.multihotspot

import android.app.Activity
import android.app.Application
import android.os.Bundle
import com.oshri.multihotspot.mgmt.MgmtAgent
import com.oshri.multihotspot.mgmt.MgmtService
import com.oshri.multihotspot.service.HotspotService

class MultiHotspotApp : Application() {
    override fun onCreate() {
        super.onCreate()
        HotspotController.init(this)
        HotspotService.createChannel(this)
        // The management agent's enrollment (if any); its service is started by the activity, at boot, or after enrolling.
        MgmtAgent.init(this)
        MgmtService.createChannel(this)
        // RC32s on USB are polled only while someone looks: an activity of this app is started (see Rc32Manager).
        registerActivityLifecycleCallbacks(object : ActivityLifecycleCallbacks {
            override fun onActivityStarted(activity: Activity) = HotspotController.onActivityVisible(true)
            override fun onActivityStopped(activity: Activity) = HotspotController.onActivityVisible(false)
            override fun onActivityCreated(activity: Activity, savedInstanceState: Bundle?) {}
            override fun onActivityResumed(activity: Activity) {}
            override fun onActivityPaused(activity: Activity) {}
            override fun onActivitySaveInstanceState(activity: Activity, outState: Bundle) {}
            override fun onActivityDestroyed(activity: Activity) {}
        })
    }
}
