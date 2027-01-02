package wifi

import "time"

// Limits are every wait, pause and threshold of this package, in one place.
type Limits struct {
	// Waits. Each has a command at least every Poll, which is segapd's sign of life for the watchdog (30 s).
	Poll        time.Duration // between two looks at something that is awaited
	Unmanaged   time.Duration // for NetworkManager to leave a new interface alone
	UnmanagedAs time.Duration // after this it is asked to, or, when it doesn't know the interface, no longer awaited
	Enable      time.Duration // from the unit's start to hostapd's ENABLED (10 s were measured on a Zero 2 W with a USB adapter)
	EndedEarly  time.Duration // a unit that isn't running this long after its start has ended
	StopKill    time.Duration // from a unit's stop to a kill
	StopGive    time.Duration // from a unit's stop to an error
	DriverWait  time.Duration // for one unbind or bind while someone waits for it
	RadioWait   time.Duration // for the radio after a bind
	Kick        time.Duration // for devices to be gone after a password was removed

	// hostapd's control socket.
	Command time.Duration // one command
	Walk    time.Duration // the whole list of devices

	// An access point that ran and ended is started at once, one that didn't start after RetryFirst, then after pauses from RetryMin doubling to RetryMax. The
	// pauses begin anew after it ran for RetryReset.
	RetryFirst, RetryMin, RetryMax, RetryReset time.Duration
	Sample                                     time.Duration // between two looks at a running access point
	Hang                                       time.Duration // hostapd doesn't answer, or isn't ENABLED, for this long: it is started again

	// A radio that went deaf (hearing.go). Silence is the time since anything was last heard over the air.
	SilentMany   time.Duration // after two or more devices were lost at once
	SilentOne    time.Duration // after the only device was lost: it may just have been carried away
	SilentListed time.Duration // while hostapd still lists devices and it isn't known whether the driver reports answers to a poll
	Suspect      time.Duration // silence that counts when the access point is started again before one of the others is over
	SilentNobody time.Duration // with nobody connected, where strangers' devices used to be heard
	Strangers    int           // so many samples with a stranger heard make them "used to be heard"
	Goodbye      time.Duration // a device that is gone so soon after it was heard has said goodbye
	PollAfter    time.Duration // silence after which the listed devices are polled
	Polls        int           // polls without an answer that make a device lost
	HelpsHostapd time.Duration // how long to listen after hostapd was started again
	HelpsDriver  time.Duration // and after the driver was loaded again
	Patience     int           // each round that brought nobody back doubles the silences, up to this factor
	// Restarts for deafness, hostapd's and the driver's together: InARow of them without a calm phase between them, then one
	// after FirstWait, and further ones after LaterWait.
	InARow                     int
	Calm, FirstWait, LaterWait time.Duration

	// An access point that has just started (trial.go). Starts that went badly: InARow of them are done again at once, then
	// there is a pause of FirstWait, doubling up to TryMax.
	TryMax     time.Duration
	TryAsk     time.Duration // between two questions to a device
	TryMost    int           // after so many without an answer they come ten times more rarely
	TryWell    time.Duration // a device that answers so long after it joined proves that the access point works
	TryFresh   time.Duration // one that answered since is a reason to wait
	TrySignal  int           // dBm: a device that is heard more quietly doesn't count
	TryGiven   int           // so many answers of the DHCP server that don't reach the device,
	TryGiving  time.Duration // over so long
	TryHalf    int           // so many questions without an answer to a device that is heard,
	TryHalfFor time.Duration // for so long
	TryNone    int           // the same for one that isn't heard at all (this and the next only as trial.go says),
	TryNoneFor time.Duration
	TryGone    int // and for one that isn't heard any more
	TryGoneFor time.Duration
	TryLosses  int           // so often a device lost the access point before TryWell was over (lost.go),
	TryLostIn  time.Duration // in so long
	TryBack    time.Duration // how soon after its goodbye it joins again then,
	TryAway    time.Duration // the same if the goodbye says that it didn't hear the access point any more,
	TryLost    time.Duration // and how soon after it was last heard, if hostapd didn't notice its leaving
	TryAnew    time.Duration // a leaving so short before the joining was only noticed by that
	TrySoon    time.Duration // between two questions to a device that came back
	TryReply   time.Duration // an answer takes less, also from a device that sleeps between the beacons
	TryDoor    time.Duration // between two looks whether a device waits for the end of the password exchange (shut.go),
	TryDoors   int           // so often one does that was connected before,
	TryDoorGap time.Duration // each time at least so long after the time before: another exchange,
	TryDoorIn  time.Duration // and the last time not longer ago (after some failures a device tries it every few minutes only)

	// A MAC that changes its network at least Jumps times in JumpsIn is reported (roam.go).
	Jumps   int
	JumpsIn time.Duration
}

// DefaultLimits are the limits of a real device.
func DefaultLimits() Limits {
	return Limits{
		Poll: 200 * time.Millisecond, Unmanaged: 10 * time.Second, UnmanagedAs: 3 * time.Second,
		Enable: 20 * time.Second, EndedEarly: 3 * time.Second,
		StopKill: 5 * time.Second, StopGive: 10 * time.Second,
		DriverWait: 15 * time.Second, RadioWait: 20 * time.Second, Kick: 3 * time.Second,
		Command: 2 * time.Second, Walk: 8 * time.Second,
		RetryFirst: 2 * time.Second, RetryMin: 45 * time.Second, RetryMax: 30 * time.Minute, RetryReset: 10 * time.Minute,
		Sample: 5 * time.Second, Hang: 30 * time.Second,
		SilentMany: 2 * time.Minute, SilentOne: 6 * time.Minute, SilentListed: 10 * time.Minute,
		Suspect: time.Minute, SilentNobody: 3 * time.Hour, Strangers: 20, Goodbye: 8 * time.Second,
		PollAfter: 15 * time.Second, Polls: 3,
		HelpsHostapd: 90 * time.Second, HelpsDriver: 3 * time.Minute, Patience: 16,
		InARow: 3, Calm: 30 * time.Minute, FirstWait: 5 * time.Minute, LaterWait: 15 * time.Minute,
		TryMax: 2 * time.Hour, TryAsk: 3 * time.Second, TryMost: 60, TryWell: 20 * time.Second, TryFresh: 10 * time.Second, TrySignal: -70,
		TryGiven: 3, TryGiving: 10 * time.Second, TryHalf: 6, TryHalfFor: 18 * time.Second,
		TryNone: 12, TryNoneFor: 45 * time.Second, TryGone: 25, TryGoneFor: 90 * time.Second,
		TryLosses: 5, TryLostIn: 2 * time.Minute, TryBack: 6 * time.Second, TryAway: 35 * time.Second, TryLost: 7 * time.Second, TryAnew: 500 * time.Millisecond,
		TrySoon: 900 * time.Millisecond, TryReply: 600 * time.Millisecond,
		TryDoor: 2 * time.Second, TryDoors: 3, TryDoorGap: 8 * time.Second, TryDoorIn: 5 * time.Minute,
		Jumps: 4, JumpsIn: 10 * time.Minute,
	}
}
