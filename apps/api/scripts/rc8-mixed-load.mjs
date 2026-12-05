import {runMixedLoad} from './rc7-mixed-load.mjs';
import {evaluateRc8,runRc8Scenarios} from './rc8-load-scenarios.mjs';

await runMixedLoad({release:'rc8',runScenarios:runRc8Scenarios,evaluateScenarios:evaluateRc8});
