# The settings files of a firmware. -DSEGAP_BOARD=osptek-p4c5 picks a board whose radio or console isn't the FireBeetle's; without it the
# FireBeetle's settings count. Delete the app's generated sdkconfig when you change it: that file wins.
set(SEGAP_BOARD "" CACHE STRING "a board with settings of its own, or empty")
set(settings sdkconfig.p4)
if(SEGAP_BOARD STREQUAL "")
    list(APPEND settings sdkconfig.radio-c6)
elseif(SEGAP_BOARD STREQUAL "osptek-p4c5")
    list(APPEND settings sdkconfig.radio-c5 sdkconfig.console-uart0 sdkconfig.board-osptek-p4c5)
else()
    message(FATAL_ERROR "no settings for the board ${SEGAP_BOARD}: see settings.cmake")
endif()
list(TRANSFORM settings PREPEND "${CMAKE_CURRENT_LIST_DIR}/")
set(SDKCONFIG_DEFAULTS "${settings}")
