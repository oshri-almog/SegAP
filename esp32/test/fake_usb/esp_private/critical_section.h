// Critical sections: when one ends, a pending interrupt runs (model.c)
#pragma once
void fake_enter(void);
void fake_exit(void);
#define DEFINE_CRIT_SECTION_LOCK_STATIC(name) struct name##_none
#define esp_os_enter_critical(l) fake_enter()
#define esp_os_exit_critical(l) fake_exit()
#define esp_os_enter_critical_isr(l) fake_enter()
#define esp_os_exit_critical_isr(l) fake_exit()
#define esp_os_enter_critical_safe(l) fake_enter()
#define esp_os_exit_critical_safe(l) fake_exit()
