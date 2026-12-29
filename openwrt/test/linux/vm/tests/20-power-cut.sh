#!/bin/bash
# The power goes while a network runs: it comes back by itself. While a change waits for its confirmation: the old settings do.
# limit: 500
. /lab/guest/lib.sh
C1=$(config '{}' "$(network 1 first-password)")
C2=$(config '{}' "$(network 1 first-password)" "$(network 2 second-password)")
case $PHASE in
1)
	until_ 20 online || fail "the Pi has no connection"
	yes_ "one network runs" setup "$C1" "$PLATFORM"
	power_cut ;;
2)
	yes_ "after the power cut it is back" join c1 first-password
	is "and works" "$(get c1 198.51.100.10)" "inet 203.0.113.2"
	yes_ "a second network, not confirmed" apply "$C2"
	yes_ "takes devices" join c2 second-password
	power_cut ;;
3)
	yes_ "after the second one the first network is back" join c1 first-password
	no_ "the network that wasn't confirmed is not" join c2 second-password
	is "the settings are the confirmed ones" "$(ctl config-get | jq '.config.groups | length')" 1 ;;
esac
end
