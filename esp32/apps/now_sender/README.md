# now_sender

An ESP-NOW sensor with a switch, for trying out SegAP's gateway, and an example for a sensor of your own. It sends a temperature
(invented), a battery level, the switch's state and a running number, and obeys the command `relay` (format `segap` only).

```
idf.py set-target esp32c6        # or esp32, esp32s3, ...
idf.py menuconfig                # "ESP-NOW sender": address of the gateway, format, key
idf.py -p <port> flash monitor
```

On the device: switch ESP-NOW on as gateway, then **Devices & sensors**, **Add a device**. For the format `raw` type the fields
`temp:f32,battery:u8,relay:bool@5,count:u32@8`. The messages themselves: [FORMAT.md](../../components/segap_espnow/FORMAT.md).

Every ten seconds it prints how many messages were sent and confirmed. What is confirmed has reached the gateway's radio; whether the
gateway understood it stands on its page.
