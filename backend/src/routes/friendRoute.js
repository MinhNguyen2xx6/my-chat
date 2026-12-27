import express from 'express';
import {
    sendRequest,
    getRequests,
    getSentRequests,
    cancelSentRequest,
    acceptRequest,
    declineRequest,
    getFriends,
    getFriendSuggestions,
    removeFriend,
} from '../controllers/friendController.js';

const router = express.Router();

router.get('/', getFriends);
router.get('/suggestions', getFriendSuggestions);
router.post('/requests', sendRequest);
router.get('/requests', getRequests);
router.get('/requests/sent', getSentRequests);
router.delete('/requests/:id', cancelSentRequest);
router.post('/requests/:id/accept', acceptRequest);
router.post('/requests/:id/decline', declineRequest);
router.delete('/:id', removeFriend);

export default router;
