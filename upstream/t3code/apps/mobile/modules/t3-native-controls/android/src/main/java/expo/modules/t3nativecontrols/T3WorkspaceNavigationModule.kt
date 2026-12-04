package expo.modules.t3nativecontrols

import android.content.Context
import android.view.ViewGroup
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.awaitTouchSlopOrCancellation
import androidx.compose.foundation.gestures.drag
import androidx.compose.ui.input.pointer.positionChange
import androidx.compose.ui.geometry.Offset
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.wrapContentSize
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.layout.positionInWindow
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.customActions
import androidx.compose.foundation.background
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.indication
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Scrim
import androidx.compose.material3.Text
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.material3.ripple
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.ComposeView
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.ViewCompositionStrategy
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.lerp
import androidx.compose.ui.unit.sp
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.viewevent.EventDispatcher
import expo.modules.kotlin.views.ExpoView

class T3WorkspaceNavigationModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("T3WorkspaceNavigation")
    View(T3WorkspaceNavigationView::class) {
      Prop("tabs") { view: T3WorkspaceNavigationView, value: List<String> -> view.tabs = value }
      Prop("tabTitles") { view: T3WorkspaceNavigationView, value: Map<String, String> ->
        view.tabTitles = value
      }
      Prop("expandedTabTitles") { view: T3WorkspaceNavigationView, value: Map<String, String> ->
        view.expandedTabTitles = value
      }
      Prop("selectedTab") { view: T3WorkspaceNavigationView, value: String ->
        view.selectedTab = value
      }
      Prop("acknowledgedTap") { view: T3WorkspaceNavigationView, value: Int ->
        view.acknowledgedTap = value
      }
      Prop("floating") { view: T3WorkspaceNavigationView, value: Boolean ->
        view.floating = value
        view.clipToPadding = !value
        view.clipChildren = !value
      }
      Prop("rail") { view: T3WorkspaceNavigationView, value: Boolean -> view.rail = value }
      Prop("dark") { view: T3WorkspaceNavigationView, value: Boolean -> view.dark = value }
      Prop("textScale") { view: T3WorkspaceNavigationView, value: Float -> view.textScale = value }
      Prop("safeAreaTop") { view: T3WorkspaceNavigationView, value: Float ->
        view.safeAreaTop = value
      }
      Prop("safeAreaBottom") { view: T3WorkspaceNavigationView, value: Float ->
        view.safeAreaBottom = value
      }
      Prop("headerHeight") { view: T3WorkspaceNavigationView, value: Float ->
        view.headerHeight = value
      }
      Prop("containerColor") { view: T3WorkspaceNavigationView, value: Int ->
        view.containerColor = value
      }
      Prop("selectedColor") { view: T3WorkspaceNavigationView, value: Int ->
        view.selectedColor = value
      }
      Prop("indicatorColor") { view: T3WorkspaceNavigationView, value: Int ->
        view.indicatorColor = value
      }
      Prop("badgeColor") { view: T3WorkspaceNavigationView, value: Int ->
        view.badgeColor = value
      }
      Prop("recentResultsLabel") { view: T3WorkspaceNavigationView, value: String ->
        view.recentResultsLabel = value
      }
      Prop("unselectedColor") { view: T3WorkspaceNavigationView, value: Int ->
        view.unselectedColor = value
      }
      Prop("unreadChats") { view: T3WorkspaceNavigationView, value: Int -> view.unreadChats = value }
      Prop("markReadLabel") { view: T3WorkspaceNavigationView, value: String -> view.markReadLabel = value }
      Events("onTabSelected", "onOverlayChange", "onMarkAllRead")
    }
  }
}

/** One Material3 selection surface moves from below the list to its leading edge. */
class T3WorkspaceNavigationView(
  context: Context,
  appContext: AppContext
) : ExpoView(context, appContext) {
  // Compose must remeasure native children when Yoga resizes the folded window.
  override val shouldUseAndroidLayout = true

  private val onMarkAllRead by EventDispatcher()
  var unreadChats by mutableStateOf(0)
  var markReadLabel by mutableStateOf("")
  private val badgeDrag = ChatBadgeDrag(this)
  private var draggingBadge by mutableStateOf(false)
  private var chatsOrigin = Offset.Zero

  private val onTabSelected by EventDispatcher()
  private val onOverlayChange by EventDispatcher()
  var tabs by mutableStateOf(listOf("threads", "pullRequests", "issues", "usage", "settings"))
  var tabTitles by mutableStateOf(emptyMap<String, String>())
  var expandedTabTitles by mutableStateOf(emptyMap<String, String>())
  var selectedTab by mutableStateOf("threads")
  var acknowledgedTap by mutableStateOf(0)
  private var pendingTap by mutableStateOf<Pair<Int, String>?>(null)
  var rail by mutableStateOf(false)
  var floating by mutableStateOf(false)
  var dark by mutableStateOf(false)
  var textScale by mutableStateOf(1f)
  var safeAreaTop by mutableStateOf(0f)
  var safeAreaBottom by mutableStateOf(0f)
  var headerHeight by mutableStateOf(56f)
  var containerColor by mutableStateOf(0)
  var selectedColor by mutableStateOf(0)
  var indicatorColor by mutableStateOf(0)
  var badgeColor by mutableStateOf(0)
  var recentResultsLabel by mutableStateOf("")
  var unselectedColor by mutableStateOf(0)

  override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
    // Fabric measures the replacement bar before attaching it on a fold.
    // Compose needs an attached window to obtain its lifecycle recomposer.
    if (!isAttachedToWindow) {
      setMeasuredDimension(
        MeasureSpec.getSize(widthMeasureSpec),
        MeasureSpec.getSize(heightMeasureSpec)
      )
      return
    }
    super.onMeasure(widthMeasureSpec, heightMeasureSpec)
  }

  override fun onLayout(changed: Boolean, left: Int, top: Int, right: Int, bottom: Int) {
    if (isAttachedToWindow) super.onLayout(changed, left, top, right, bottom)
  }

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    requestLayout()
  }

  init {
    addView(
      ComposeView(context).apply {
        clipChildren = false
        setViewCompositionStrategy(
          ViewCompositionStrategy.DisposeOnDetachedFromWindowOrReleasedFromPool
        )
        setContent {
          MaterialTheme(colorScheme = if (dark) darkColorScheme() else lightColorScheme()) {
            if (rail) {
              rail()
            } else if (floating) {
              floatingTabs()
            } else {
              bottomTabs()
            }
          }
        }
      },
      LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
    )
  }

  @Composable
  private fun bottomTabs() {
    val shownTab = pendingTap?.takeIf { it.first > acknowledgedTap }?.second ?: selectedTab
    Row(Modifier.fillMaxSize().background(Color(containerColor)).selectableGroup()) {
      tabs.forEach { tab ->
        val selected = shownTab == tab
        val hasNewResults = tab == "recent" && recentResultsLabel.isNotEmpty()
        val tint = Color(if (selected) selectedColor else unselectedColor)
        val interaction = remember(tab) { MutableInteractionSource() }
        Box(
          modifier = Modifier
            .weight(1f)
            .fillMaxHeight()
            .then(chatsGesture(tab))
            .selectable(
              selected = selected,
              role = Role.Tab,
              interactionSource = interaction,
              indication = null,
              onClick = {
                val tap = maxOf(pendingTap?.first ?: 0, acknowledgedTap) + 1
                pendingTap = tap to tab
                onTabSelected(mapOf("tab" to tab, "tap" to tap))
              },
            )
            .semantics {
              contentDescription = expandedTabTitle(tab)
              if (hasNewResults) stateDescription = recentResultsLabel
            },
          contentAlignment = Alignment.Center,
        ) {
          Column(horizontalAlignment = Alignment.CenterHorizontally) {
            Box(
              modifier = Modifier
                .size(26.dp)
                .indication(interaction, ripple(bounded = false, radius = 20.dp, color = tint)),
              contentAlignment = Alignment.Center,
            ) {
              Icon(tabIconPainter(tab, outlined = !selected), contentDescription = null, tint = tint)
              if (hasNewResults) RecentResultsDot(Modifier.align(Alignment.TopEnd))
              if (tab == "threads") ChatsBadge(Modifier.align(Alignment.TopEnd))
            }
            Text(tabTitle(tab), color = tint, fontSize = 11.sp, lineHeight = 13.sp, maxLines = 1)
          }
        }
      }
    }
  }

  @Composable
  private fun floatingTabs() {
    Surface(
      modifier = Modifier.fillMaxSize().padding(8.dp),
      shape = CircleShape,
      color = Color(containerColor),
      shadowElevation = 6.dp,
    ) {
      Row(
        modifier = Modifier.fillMaxSize().selectableGroup(),
        verticalAlignment = Alignment.CenterVertically,
      ) {
        tabs.forEach { tab ->
          val selected = selectedTab == tab
          val hasNewResults = tab == "recent" && recentResultsLabel.isNotEmpty()
          val tint = Color(if (selected) selectedColor else unselectedColor)
          Box(
            modifier = Modifier
              .weight(1f)
              .fillMaxHeight()
              .clip(CircleShape)
              .then(chatsGesture(tab))
              .selectable(
                selected = selected,
                role = Role.Tab,
                onClick = { onTabSelected(mapOf("tab" to tab)) },
              )
              .semantics {
                contentDescription = expandedTabTitle(tab)
                if (hasNewResults) stateDescription = recentResultsLabel
              }
              .padding(4.dp)
              .background(if (selected) Color(indicatorColor) else Color.Transparent, CircleShape),
            contentAlignment = Alignment.Center,
          ) {
            Box(Modifier.size((32 * textScale).dp), contentAlignment = Alignment.Center) {
              Icon(
                tabIconPainter(tab),
                contentDescription = null,
                modifier = Modifier.size((24 * textScale).dp),
                tint = tint,
              )
              if (hasNewResults) RecentResultsDot(Modifier.align(Alignment.TopEnd))
              if (tab == "threads") ChatsBadge(Modifier.align(Alignment.TopEnd))
            }
          }
        }
      }
    }
  }

  private fun clearBadge() {
    if (unreadChats > 0) onMarkAllRead(emptyMap<String, Any>())
  }

  private fun chatsGesture(tab: String): Modifier {
    if (tab != "threads" || unreadChats <= 0) return Modifier
    return Modifier
      .semantics {
        stateDescription = unreadChats.toString()
        customActions = listOf(CustomAccessibilityAction(markReadLabel) { clearBadge(); true })
      }
      .onGloballyPositioned { chatsOrigin = it.positionInWindow() }
      .pointerInput(Unit) {
        try {
          awaitEachGesture {
            val down = awaitFirstDown(requireUnconsumed = false)
            val start = chatsOrigin + down.position
            if (!badgeDrag.contains(start.x, start.y)) return@awaitEachGesture
            val firstMove = awaitTouchSlopOrCancellation(down.id) { change, _ -> change.consume() }
              ?: return@awaitEachGesture
            badgeDrag.start(if (unreadChats > 99) "99+" else unreadChats.toString())
            draggingBadge = true
            val initialDelta = firstMove.position - down.position
            badgeDrag.move(initialDelta.x, initialDelta.y)
            val released = drag(firstMove.id) { change ->
              val delta = change.positionChange()
              badgeDrag.move(delta.x, delta.y)
              change.consume()
            }
            badgeDrag.release(allowClear = released, onClear = ::clearBadge) { draggingBadge = false }
          }
        } finally {
          badgeDrag.reset()
          draggingBadge = false
        }
      }
  }

  @Composable
  private fun ChatsBadge(modifier: Modifier) {
    if (unreadChats == 0) return
    Box(
      modifier.wrapContentSize(Alignment.Center, unbounded = true).offset(x = 8.dp, y = (-2).dp)
        .height(16.dp).widthIn(min = 16.dp)
        .onGloballyPositioned {
          val pos = it.positionInWindow()
          badgeDrag.anchor(pos.x + it.size.width / 2f, pos.y + it.size.height / 2f, it.size.width)
        }
        .alpha(if (draggingBadge) 0f else 1f)
        .background(Color(ChatBadgeDrag.RED), CircleShape).padding(horizontal = 3.dp)
        .clearAndSetSemantics {},
      contentAlignment = Alignment.Center,
    ) {
      Text(if (unreadChats > 99) "99+" else unreadChats.toString(), color = Color.White,
        fontSize = 10.sp, lineHeight = 12.sp, maxLines = 1, softWrap = false)
    }
  }

  @Composable
  private fun RecentResultsDot(modifier: Modifier) {
    Box(modifier.size(5.dp).background(Color(badgeColor), CircleShape))
  }

  @Composable
  private fun rail() {
    // One rail surface widens in place over the list. Material's ModalWideNavigationRail
    // instead moves its destinations into a dialog window copy, which blanks them for a few
    // frames while the window attaches and lays them out at a different height.
    var expanded by remember { mutableStateOf(false) }
    // React Native sizes this view to the rail. While the rail is open it spans the workspace,
    // and it only widens once the host has made room, so the surface is never clipped.
    var roomy by remember { mutableStateOf(false) }
    val progress by animateFloatAsState(
      targetValue = if (expanded && roomy) 1f else 0f,
      animationSpec = MaterialTheme.motionScheme.defaultSpatialSpec(),
    )
    val overlay = expanded || progress != 0f
    LaunchedEffect(overlay) { onOverlayChange(mapOf("overlay" to overlay)) }
    // The activity handles Back before React Native, so an open rail closes first.
    val backDispatcher = (appContext.currentActivity as? ComponentActivity)?.onBackPressedDispatcher
    DisposableEffect(backDispatcher, expanded) {
      val callback = object : OnBackPressedCallback(expanded) {
        override fun handleOnBackPressed() {
          expanded = false
        }
      }
      backDispatcher?.addCallback(callback)
      onDispose { callback.remove() }
    }
    val density = LocalDensity.current
    Box(
      Modifier.fillMaxSize().onSizeChanged {
        roomy = with(density) { it.width.toDp() } >= EXPANDED_RAIL_WIDTH
      },
    ) {
      val fraction = progress.coerceIn(0f, 1f)
      val railShape = RoundedCornerShape(topEnd = 16.dp * fraction, bottomEnd = 16.dp * fraction)
      if (fraction > 0f) {
        Scrim(
          contentDescription = "Close navigation rail",
          onClick = { expanded = false },
          alpha = { fraction },
        )
      }
      Column(
        Modifier
          .fillMaxHeight()
          .width(lerp(RAIL_WIDTH, EXPANDED_RAIL_WIDTH, progress.coerceAtLeast(0f)))
          .shadow(RAIL_SHADOW * fraction, railShape, clip = false)
          .background(Color(containerColor), railShape)
          .padding(top = safeAreaTop.dp, bottom = safeAreaBottom.dp + 12.dp)
          .selectableGroup(),
      ) {
        // As tall as the list toolbar so the menu lines up with the toolbar's actions.
        Box(
          Modifier.height(headerHeight.dp).padding(start = RAIL_INSET),
          contentAlignment = Alignment.CenterStart,
        ) {
          IconButton(
            onClick = { expanded = !expanded },
            modifier = Modifier.semantics {
              contentDescription =
                if (expanded) "Collapse navigation rail" else "Expand navigation rail"
            },
          ) {
            Icon(
              painterResource(R.drawable.t3_menu),
              contentDescription = null,
              tint = Color(unselectedColor),
            )
          }
        }
        Spacer(Modifier.weight(1f))
        tabs.forEach { tab ->
          railItem(tab, fraction) {
            expanded = false
            onTabSelected(mapOf("tab" to tab))
          }
        }
        Spacer(Modifier.weight(1f))
      }
    }
  }

  /**
   * A destination whose indicator stretches from a circle around the icon into a pill around
   * the icon and label. The icon never moves, so the collapsed and expanded rails share it.
   */
  @Composable
  private fun railItem(tab: String, fraction: Float, onClick: () -> Unit) {
    val selected = selectedTab == tab
    val title = expandedTabTitle(tab)
    val tint = Color(if (selected) selectedColor else unselectedColor)
    Box(
      Modifier
        .padding(start = RAIL_INSET, bottom = 4.dp)
        .height(ITEM_HEIGHT)
        .width(lerp(ITEM_HEIGHT, EXPANDED_RAIL_WIDTH - RAIL_INSET * 2, fraction))
        .clip(CircleShape)
        .background(if (selected) Color(indicatorColor) else Color.Transparent)
        .then(chatsGesture(tab))
        .selectable(selected = selected, role = Role.Tab, onClick = onClick)
        .semantics { contentDescription = title },
    ) {
      Row(
        Modifier.fillMaxHeight().padding(start = (ITEM_HEIGHT - ICON_SIZE) / 2).clipToBounds(),
        verticalAlignment = Alignment.CenterVertically,
      ) {
        Box(Modifier.size(ICON_SIZE), contentAlignment = Alignment.Center) {
          Icon(tabIconPainter(tab), contentDescription = null, tint = tint)
          if (tab == "threads") ChatsBadge(Modifier.align(Alignment.TopEnd))
          if (tab == "recent" && recentResultsLabel.isNotEmpty()) RecentResultsDot(Modifier.align(Alignment.TopEnd))
        }
        Text(
          title,
          Modifier.padding(start = 12.dp).alpha(labelAlpha(fraction)).clearAndSetSemantics {},
          color = tint,
          style = MaterialTheme.typography.labelLarge,
          fontSize = (14 * textScale).sp,
          maxLines = 1,
          softWrap = false,
        )
      }
    }
  }

  private fun tabTitle(tab: String) = tabTitles[tab] ?: when (tab) {
    "dsh" -> "DSH"
    "recent" -> "Recent"
    "threads" -> "Chats"
    "pullRequests" -> "Pulls"
    "issues" -> "Issues"
    "workflows" -> "Workflows"
    "usage" -> "Usage"
    else -> "Settings"
  }

  private fun expandedTabTitle(tab: String) =
    expandedTabTitles[tab] ?: if (tab == "pullRequests") "Pull requests" else tabTitle(tab)

  @Composable
  private fun tabIconPainter(tab: String, outlined: Boolean = false) = painterResource(
    when (tab) {
      "dsh" -> R.drawable.t3_dsh
      "recent" -> R.drawable.t3_recent
      "threads" -> if (outlined) R.drawable.t3_chats_outline else R.drawable.t3_chats
      "pullRequests" -> R.drawable.t3_pull_requests
      "issues" -> R.drawable.t3_issues
      "workflows" -> R.drawable.t3_workflows
      "usage" -> R.drawable.t3_usage
      else -> if (outlined) R.drawable.t3_settings_outline else R.drawable.t3_settings
    }
  )

  private companion object {
    // Material's 80dp compact rail, minus 8dp: still a 48dp touch target with 12dp margins.
    val RAIL_WIDTH = 72.dp
    val EXPANDED_RAIL_WIDTH = 240.dp
    val RAIL_INSET = 12.dp
    val ITEM_HEIGHT = 48.dp
    val ICON_SIZE = 24.dp
    val RAIL_SHADOW = 6.dp

    // Labels fade in over the second half of the widening, once there is room for them, and
    // fade out over the first half of the narrowing, before the surface clips them.
    fun labelAlpha(fraction: Float) = ((fraction - 0.5f) / 0.5f).coerceIn(0f, 1f)
  }
}
