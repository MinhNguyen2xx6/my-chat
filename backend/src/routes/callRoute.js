import express from 'express';
import { getIceServers, getPendingCall, getCallHistory } from '../controllers/callController.js';

const router = express.Router();

router.get('/ice-servers', getIceServers);
router.get('/pending', getPendingCall);
router.get('/history', getCallHistory);

export default router;
