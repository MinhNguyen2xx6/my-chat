import {
    LocalStorageDriver,
    DEFAULT_UPLOADS_DIR,
    isValidStorageKey,
    computeStableExpiry,
    signKey,
    verifySignedKey,
} from './localStorage.js';

let activeStorage = new LocalStorageDriver();

export const getStorage = () => activeStorage;

// Dùng cho test hoặc chuyển driver (ví dụ R2 ở Phase 5) mà không sửa controller
export const setStorage = (driver) => {
    activeStorage = driver;
};

export const resetStorageToLocal = (rootDir) => {
    activeStorage = new LocalStorageDriver(rootDir);
    return activeStorage;
};

export {
    LocalStorageDriver,
    DEFAULT_UPLOADS_DIR,
    isValidStorageKey,
    computeStableExpiry,
    signKey,
    verifySignedKey,
};
