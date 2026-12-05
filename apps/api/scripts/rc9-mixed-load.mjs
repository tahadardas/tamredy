// RC9 runs the RC8 scenarios and thresholds unchanged so results stay comparable.
import {runMixedLoad} from './rc7-mixed-load.mjs';
import {evaluateRc8,runRc8Scenarios} from './rc8-load-scenarios.mjs';

await runMixedLoad({release:'rc9',runScenarios:runRc8Scenarios,evaluateScenarios:evaluateRc8});
