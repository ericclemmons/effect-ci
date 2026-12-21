# Times every test file on its own (wall and CPU seconds, children included) into
# scripts/test-weights.json, for scripts/test.ts to balance its shards: `python3 scripts/test-weigh.py`.
# Python because Node can't read a child's CPU time (getrusage RUSAGE_CHILDREN).
import glob, json, os, resource, subprocess, sys, time
from concurrent.futures import ThreadPoolExecutor

patterns = ["packages/*/src/*.test.ts", "apps/*/src/*.test.ts", "test/apps/*/src/*.test.ts", "scripts/*.test.ts",
            "examples/traced-cache/verification/*.test.ts"]
files = sorted(f for p in patterns for f in glob.glob(p))
script = ("import resource,subprocess,sys,time\nt=time.time()\n"
          "subprocess.call(['node','--test','--test-reporter=dot',sys.argv[1]],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)\n"
          "r=resource.getrusage(resource.RUSAGE_CHILDREN)\nprint(time.time()-t, r.ru_utime+r.ru_stime)")

def weigh(file):
    wall, cpu = map(float, subprocess.check_output([sys.executable, "-I", "-c", script, file], text=True).split())
    return file, [round(wall, 1), round(cpu, 1)]

with ThreadPoolExecutor(int(sys.argv[1]) if len(sys.argv) > 1 else 4) as pool:
    weights = dict(pool.map(weigh, files))
with open("scripts/test-weights.json", "w") as out:
    out.write(json.dumps(dict(sorted(weights.items())), indent=2) + "\n")
