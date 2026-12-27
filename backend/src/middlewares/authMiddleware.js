import jwt from "jsonwebtoken";
import User from "../models/User.js";
import Session from "../models/Session.js";

export const protectedRoute = (req, res, next) => {
    try {
        //lay token tu header
        const authHeader = req.headers["authorization"];
        const token = authHeader && authHeader.split(" ")[1]; // Bearer <token> de xac minh nguoi dung

        if (!token){
            return res.status(401).json({message: "Khong tim thay access token"});
        }
        //xac nhan token hop le
        jwt.verify(token, process.env.ACCESS_TOKEN_SECRET, async (err, decodedUser) => {
            if (err){
                return res.status(401).json({message: "Access token da bi het han hoac khong dung"});
            }

            // Neu JWT co gan sid -> kiem tra session chua bi thu hoi (thu hoi phien tuc thoi)
            if (decodedUser.sid) {
                const activeSession = await Session.exists({
                    _id: decodedUser.sid,
                    userId: decodedUser.userId,
                    expiresAt: { $gt: new Date() },
                });
                if (!activeSession) {
                    return res.status(401).json({ message: "Phien dang nhap da bi thu hoi" });
                }
            }

            //tim user
            const user = await User.findById(decodedUser.userId).select("-hashedPassword");
            if (!user) {
                return res.status(404).json({message: "Thong tin nguoi dung khong ton tai"});
            }

            //tra user ve trong req
            req.user = user;
            req.sessionId = decodedUser.sid || null;
            next();
        });
    } catch (error) {
        console.error("Loi khi xac minh JWT trong authMiddleware", error);
        return res.status(500).json({message: "Loi he thong"});
    }
};