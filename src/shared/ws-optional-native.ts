// ws catches this module evaluation failure and selects its portable pure-JS
// implementation. Never resolve optional native peers outside the verified dist.
throw new Error('slack_ws_optional_native_disabled');
