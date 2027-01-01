# A sensor with SegAP

```
powershell -ExecutionPolicy Bypass -File ..\..\idf.ps1 ../examples/sensor build
```

In a project elsewhere: change `SEGAP` in `CMakeLists.txt`, copy `partitions_16MB.csv` and name it in `sdkconfig.defaults`, then build
with `idf.py` as usual. What the calls do: `components/segap/include/segap.h`.
