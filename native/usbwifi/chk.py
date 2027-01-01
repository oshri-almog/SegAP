#!/usr/bin/env python3
# chk.py [module.ko ...]: does the tree / a built module match the car's kernel? Reads only.
#  - every symbol CRC of the built tree (out/Module.symvers) against the car's kernel image (car.symvers)
#  - each module: vermagic, imports (exported by the car's kernel or a given module, same CRC in tree and car),
#    and every kernel struct it shares with the car's own Wi-Fi driver (DWARF): size, member offsets and types
# It works in ~/usbwifi. car_sprdwl_ng.ko is the maker's file and not published here: without it the structs are not compared.
import subprocess as sp,re,sys,os
D=os.path.expanduser('~/usbwifi/')
def symv(p):
    r={}
    for l in open(p):
        f=l.rstrip('\n').split('\t'); r[f[1]]=(int(f[0],16),f[2])
    return r
if not os.path.exists(D+'car.symvers'):
    print('chk.py: no '+D+'car.symvers (it is in native/usbwifi): nothing compared'); sys.exit(0)
car=symv(D+'car.symvers'); tree=symv(D+'out/Module.symvers') if os.path.exists(D+'out/Module.symvers') else {}
if tree:
    t={k:v for k,v in tree.items() if v[1]=='vmlinux'}
    same=[k for k in t if k in car and car[k][0]==t[k][0]]; diff=[k for k in t if k in car and car[k][0]!=t[k][0]]
    print(f'tree: {len(t)} exports, car {len(car)}; same CRC {len(same)}, different {len(diff)}, only car {len(set(car)-set(t))}, only tree {len(set(t)-set(car))}')
    if diff: print('  different:',' '.join(sorted(diff)[:60]))
def run(*a): return sp.run(a,capture_output=True,text=True,errors='replace').stdout
def structs(ko):
    out={}; cur=None
    for l in run('pahole','--suppress_aligned_attribute',ko).splitlines():
        m=re.match(r'^(struct|union) (\w+) \{',l)
        if m: cur=m[2]; b=[]; continue
        if cur is None: continue
        m=re.search(r'/\* size: (\d+)',l)
        if m: size=int(m[1]); continue
        if l.startswith('}'): out.setdefault(cur,(size,tuple(b))); cur=None; continue
        m=re.match(r'\s+(.*?);\s*/\*\s*([\d:]+)\s+([\d:]+)\s*\*/',l)
        if m: b.append((re.sub(r'\s+',' ',m[1]),m[2],m[3]))
    return out
mods=sys.argv[1:]; bad=0
if mods:
    own={}; vm='4.14.133 SMP preempt mod_unload modversions aarch64'
    if os.path.exists(D+'car_sprdwl_ng.ko'):
        own=structs(D+'car_sprdwl_ng.ko'); vm=run('modinfo','-F','vermagic',D+'car_sprdwl_ng.ko').strip()
    else: print('chk.py: no '+D+'car_sprdwl_ng.ko: the structs are not compared')
    given={}
    for k in mods:
        for l in run('nm',k).splitlines():
            m=re.match(r'^[0-9a-f]+ A __crc_(\w+)$',l)
            if m: given[m[1]]=os.path.basename(k)
    for k in mods:
        v=run('modinfo','-F','vermagic',k).strip(); ok=v==vm
        imp=[l.split() for l in run('modprobe','--dump-modversions',k).splitlines()]
        und={l.split()[-1] for l in run('nm','-u',k).splitlines()}
        miss=[s for s in und if s not in car and s not in given]
        no=[s for c,s in imp if s in car and int(c,16)!=car[s][0]]
        tr=[s for c,s in imp if s in car and s in tree and tree[s][0]!=car[s][0]]
        s=structs(k); common=set(s)&set(own); d=[n for n in common if s[n]!=own[n]]
        print(f'{os.path.basename(k)}: vermagic {"ok" if ok else "DIFFERS "+v}; {len(imp)} imports, missing {len(miss)} {sorted(miss)[:12]}, CRC differs {no[:12]}, tree differs {tr[:12]}; {len(common)} shared structs, different {len(d)}')
        for n in sorted(d)[:15]:
            a,b=own[n],s[n]; x=next((f'{p} / {q}' for p,q in zip(a[1],b[1]) if p!=q),'member count'); print(f'   {n}: car {a[0]} bytes, here {b[0]}; first difference: {x}')
        bad+=(not ok)+len(miss)+len(no)+len(tr)
    print('RESULT','OK' if not bad else 'NOT OK')
