package com.oshri.multihotspot.widget

import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.text.SpannableString
import android.text.SpannableStringBuilder
import android.text.Spanned
import android.text.style.ForegroundColorSpan
import android.view.View
import android.widget.RemoteViews
import android.widget.RemoteViewsService
import androidx.compose.ui.graphics.toArgb
import com.oshri.multihotspot.R
import com.oshri.multihotspot.netmap.MapColor
import com.oshri.multihotspot.ui.CONN_DARK
import com.oshri.multihotspot.ui.Part
import com.oshri.multihotspot.ui.Quality
import com.oshri.multihotspot.ui.groupColor
import com.oshri.multihotspot.ui.usbLinkColor

/**
 * The widget's device list ([widgetRows], one row each), for the launcher's list view: rows as
 * [HotspotWidget.render] last sent them ([HotspotWidget.listRows]). Tapping a row opens the app.
 */
class WidgetListService : RemoteViewsService() {

    override fun onGetViewFactory(intent: Intent): RemoteViewsFactory = Factory(applicationContext)

    private class Factory(private val context: Context) : RemoteViewsFactory {
        @Volatile private var rows: List<WidgetRow> = emptyList()

        override fun onCreate() {
            rows = HotspotWidget.listRows(context)
        }

        override fun onDataSetChanged() {
            rows = HotspotWidget.listRows(context)
        }

        override fun onDestroy() {}

        override fun getCount(): Int = rows.size

        override fun getViewAt(position: Int): RemoteViews =
            rows.getOrNull(position)?.let { rowViews(context, it) } ?: blank(context)

        /** A blank row while one loads, rather than Android's "Loading…" on each. */
        override fun getLoadingView(): RemoteViews = blank(context)

        override fun getViewTypeCount(): Int = 2

        override fun getItemId(position: Int): Long = rows.getOrNull(position)?.key?.hashCode()?.toLong() ?: position.toLong()

        override fun hasStableIds(): Boolean = true
    }

    companion object {
        private const val WHITE = 0xFFFFFFFF.toInt()
        private const val MUTED = 0x99FFFFFF.toInt()
        private const val DIMMED = 0x80FFFFFF.toInt()
        /** The widget's error text colour (its message line). */
        private const val ERROR = 0xFFFFB4AB.toInt()

        /** The map's link-quality colours in its dark theme (the widget is dark). */
        private val QUALITY = mapOf(
            Quality.GOOD to 0xFF3FB950.toInt(),
            Quality.FAIR to 0xFFD29922.toInt(),
            Quality.POOR to 0xFFF85149.toInt(),
            Quality.NONE to MUTED,
        )

        private fun blank(context: Context) = RemoteViews(context.packageName, R.layout.widget_client_row).apply {
            setViewVisibility(R.id.row_dot, View.INVISIBLE)
        }

        /** One row: guide, coloured mark, name (with its device count), IP, then its link or what is wrong with it. */
        internal fun rowViews(context: Context, r: WidgetRow): RemoteViews {
            val v = RemoteViews(context.packageName, if (r.isGroup) R.layout.widget_group_row else R.layout.widget_client_row)
            v.setViewVisibility(R.id.row_guide, if (r.guide.isEmpty()) View.GONE else View.VISIBLE)
            v.setTextViewText(R.id.row_guide, guideText(r.guide))
            if (r.kind == WidgetRowKind.NOTE) {
                v.setViewVisibility(R.id.row_dot, View.GONE)
            } else {
                // A box for the phone and the routers (as on the map), a dot for a network and a device.
                v.setTextViewText(R.id.row_dot, if (r.kind == WidgetRowKind.PHONE || r.kind == WidgetRowKind.ROUTER) "■" else "●")
                v.setTextColor(R.id.row_dot, if (r.kind == WidgetRowKind.PHONE) WHITE else colorOf(r.color))
            }
            val name = SpannableStringBuilder(r.name)
            r.count?.let { n ->
                val start = name.length
                name.append(" ($n)")
                name.setSpan(ForegroundColorSpan(MUTED), start, name.length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
            }
            v.setTextViewText(R.id.row_name, name)
            v.setTextColor(R.id.row_name, if (r.kind == WidgetRowKind.NOTE) MUTED else if (r.active) WHITE else DIMMED)
            v.setViewVisibility(R.id.row_ip, if (r.ip == null) View.GONE else View.VISIBLE)
            v.setTextViewText(R.id.row_ip, r.ip ?: "")
            v.setTextColor(R.id.row_ip, if (r.active) 0xD9FFFFFF.toInt() else DIMMED)
            val hint: CharSequence = r.note ?: hintText(r.hint)
            v.setViewVisibility(R.id.row_hint, if (hint.isEmpty()) View.GONE else View.VISIBLE)
            v.setTextViewText(R.id.row_hint, hint)
            v.setTextColor(R.id.row_hint, if (r.note != null) ERROR else 0xB3FFFFFF.toInt())
            v.setContentDescription(
                R.id.row_root,
                listOfNotNull(
                    r.name, r.count?.let { "$it device${if (it == 1) "" else "s"}" }, r.ip?.takeIf { it != "…" }, r.note ?: r.hintText.ifEmpty { null },
                ).joinToString(", "),
            )
            // Opens the app (the list's template intent: HotspotWidget.render).
            v.setOnClickFillInIntent(R.id.row_root, Intent())
            return v
        }

        /**
         * The guide in box-drawing characters only, so every cell is as wide in any font: a blank cell is a line drawn
         * in no colour.
         */
        private fun guideText(guide: String): CharSequence {
            val s = SpannableString(guide.replace(' ', '─'))
            guide.forEachIndexed { i, c ->
                if (c == ' ') s.setSpan(ForegroundColorSpan(Color.TRANSPARENT), i, i + 1, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
            }
            return s
        }

        /** The link's values in their quality colours, as on the map. */
        private fun hintText(parts: List<Part>): CharSequence {
            val b = SpannableStringBuilder()
            parts.forEach { p ->
                val start = b.length
                b.append(p.text)
                p.q?.let { QUALITY[it] }?.let { b.setSpan(ForegroundColorSpan(it), start, b.length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE) }
            }
            return b
        }

        /** A connection's colour on the widget's dark background: the app's network and link colours, the map's others. */
        private fun colorOf(c: MapColor): Int = when (c) {
            is MapColor.Group -> groupColor(c.index).toArgb()
            is MapColor.Link -> usbLinkColor(c.index).toArgb()
            is MapColor.Conn -> CONN_DARK[c.conn]?.toArgb() ?: MUTED
            MapColor.Muted -> MUTED
        }
    }
}
