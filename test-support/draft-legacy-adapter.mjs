// External CLI adapter for the weak-transport acceptance case only.
import {pathToFileURL} from 'node:url';
process.argv[1]=process.env.RAW_TEST_LEGACY_CLI;
await import(pathToFileURL(process.argv[1]).href);
