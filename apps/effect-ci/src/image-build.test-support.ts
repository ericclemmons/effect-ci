/** A recorded run that built its image (0.1.371, 24 December 2026): its Workflow's steps, in ms from its start. */
const image = "image-f34bb05fe64b", build = `build ${image}:`;
const steps: ReadonlyArray<readonly [string, number, number]> = [
  ["host release", 2539, 2562], ["dependencies", 2632, 3085], ["identify the image", 3108, 3131], [`${image}: available`, 5394, 6151],
  [`${build}identify the image`, 6175, 6198], [`${build}workspace-lineage:plan`, 6223, 6276], [`${build}checkout`, 6304, 11415], [`${build}checkout:commit`, 11441, 11500],
  [`${build}command:["build ${image}",1]:id`, 11549, 11572], [`${build}command:["build ${image}",1]:launch`, 11595, 11677], [`${build}command:["build ${image}",1]:result`, 11702, 23622], [`${build}build ${image}:commit`, 23651, 23711],
  [`${build}command:["push ${image}",1]:id`, 23767, 23790], [`${build}command:["push ${image}",1]:launch`, 23814, 25365], [`${build}command:["push ${image}",1]:result`, 25389, 40536], [`${build}push ${image}:commit`, 40563, 40623],
  [`${image}: prepare`, 40651, 129900], [`${image}: clean up images`, 129924, 129954], [`${image}: dependencies`, 129977, 130499], [`${image}:identify the image`, 130527, 130550],
  [`${image}:start:"test"`, 132164, 136479], [`${image}:command:["test",2]:launch`, 159748, 159861], [`${image}:command:["test",2]:result`, 159888, 168533], [`${image}:check:"test"`, 168596, 168619],
];
/** Its events up to `until`, or all of them; without `built` the host had the image. */
export const imageRun = (began: number, { until = Infinity, built = true } = {}) => [
  { type: "workflow_started", timestamp: began },
  ...steps.filter(([name]) => built || !name.startsWith(build) && !name.endsWith(": prepare") && !name.endsWith("clean up images")).flatMap(([name, start, end]) => {
    const kind = name.endsWith(":result") ? "wait" : "step", stepName = `${name}-1`;
    return [{ type: `${kind}_started`, stepName, timestamp: began + start },
      { type: `${kind}_completed`, stepName, timestamp: began + end, ...(name.endsWith('check:"test"') ? { output: { check: "test", result: "passed", because: { reason: "no-earlier-pass" } } } : {}) }];
  }),
  { type: "workflow_completed", timestamp: began + 170_072 },
].filter(({ timestamp }) => timestamp <= began + until).sort((a, b) => a.timestamp - b.timestamp);
