import express from 'express';
import {
    openConversation,
    createGroup,
    updateGroup,
    updateGroupAvatar,
    addGroupMembers,
    removeGroupMember,
    leaveGroup,
    updateGroupAdmin,
    updateConversationPreferences,
    listConversations,
    getConversation,
    deleteConversation,
    clearMessages,
    markAsRead,
    getMessages,
    searchConversationMessages,
    getConversationMedia,
    downloadMessageFile,
    sendText,
    sendImage,
    sendFile,
    editMessage,
    recallMessage,
    toggleReaction,
} from '../controllers/conversationController.js';
import { uploadImage, uploadAttachment } from '../middlewares/upload.js';

const router = express.Router();

router.get('/', listConversations);
router.post('/', openConversation);
router.post('/group', createGroup);

router.get('/:id', getConversation);
router.delete('/:id', deleteConversation);
router.patch('/:id/preferences', updateConversationPreferences);
router.patch('/:id/group', updateGroup);
router.post('/:id/group/avatar', uploadImage, updateGroupAvatar);
router.post('/:id/members', addGroupMembers);
router.delete('/:id/members/:userId', removeGroupMember);
router.post('/:id/leave', leaveGroup);
router.patch('/:id/admins', updateGroupAdmin);
router.post('/:id/read', markAsRead);

router.get('/:id/media', getConversationMedia);
router.get('/:id/messages', getMessages);
router.get('/:id/messages/search', searchConversationMessages);
router.delete('/:id/messages', clearMessages);
router.post('/:id/messages', sendText);
router.post('/:id/messages/image', uploadImage, sendImage);
router.post('/:id/messages/file', uploadAttachment, sendFile);
router.patch('/:id/messages/:messageId', editMessage);
router.delete('/:id/messages/:messageId', recallMessage);
router.post('/:id/messages/:messageId/reactions', toggleReaction);
router.get('/:id/messages/:messageId/download', downloadMessageFile);

export default router;
