import {
    LocalStorageDriver,
    DEFAULT_UPLOADS_DIR,
    isValidStorageKey,
    computeStableExpiry,
    signKey,
    verifySignedKey,
} from './localStorage.js';
import { R2StorageDriver } from './r2Storage.js';

const createDefaultStorage = () => {
    if ((process.env.STORAGE_DRIVER || '').toLowerCase() === 'r2') {
        return new R2StorageDriver();
    }
    return new LocalStorageDriver();
};

let activeStorage = createDefaultStorage();

export const getStorage = () => activeStorage;

export const setStorage = (driver) => {
    activeStorage = driver;
};

export const resetStorageToLocal = (rootDir) => {
    activeStorage = new LocalStorageDriver(rootDir);
    return activeStorage;
};

export {
    LocalStorageDriver,
    R2StorageDriver,
    DEFAULT_UPLOADS_DIR,
    isValidStorageKey,
    computeStableExpiry,
    signKey,
    verifySignedKey,
};
