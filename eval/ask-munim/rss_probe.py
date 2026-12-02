import sys
import psutil

pid = int(sys.argv[1])
proc = psutil.Process(pid)
rss = proc.memory_info().rss
children = []
for child in proc.children(recursive=True):
    try:
        crss = child.memory_info().rss
        rss += crss
        children.append((child.pid, child.name(), crss))
    except psutil.Error:
        pass
print(f"pid={pid} totalRssMB={rss / (1024*1024):.1f}")
for cpid, name, crss in children:
    print(f"  child pid={cpid} name={name} rssMB={crss / (1024*1024):.1f}")
