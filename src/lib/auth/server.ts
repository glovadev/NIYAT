import "server-only";
import { NextRequest } from "next/server";
import { cookies } from "next/headers";
import jwt from "jsonwebtoken";
import { serverEnv } from "@/lib/config/env";
import { verifyIdToken, verifySessionCookie } from "@/lib/firebase/admin";
import { connectToDatabase } from "@/lib/db/mongoose";
import { UserProfile, IUserProfile } from "@/models/UserProfile";
import { DecodedIdToken } from "firebase-admin/auth";

export interface AuthenticatedContext {
  token: DecodedIdToken;
  profile: IUserProfile;
}

/**
 * Extracts and verifies authentication identity from either:
 * 1. Authorization: Bearer <FirebaseIdToken> header (Route Handlers / API requests)
 * 2. __session=<FirebaseSessionCookie> cookie (Server Components & SSR)
 */
export async function getAuthenticatedUser(
  req?: NextRequest
): Promise<AuthenticatedContext | null> {
  try {
    let decoded: DecodedIdToken | null = null;

    // 1. Development mode fast bypass (Header, Bearer, or Cookie)
    if (process.env.NODE_ENV === "development") {
      const devHeader = req?.headers.get("x-dev-admin");
      const authHeader = req?.headers.get("authorization");
      let devCookie = req?.cookies.get("__session")?.value;
      if (!devCookie) {
        try {
          const cookieStore = await cookies();
          devCookie = cookieStore.get("__session")?.value;
        } catch (_) {}
      }

      if (
        devHeader === "true" ||
        authHeader === "Bearer dev-admin-session" ||
        devCookie === "dev-admin-session"
      ) {
        await connectToDatabase();
        let devProfile = await UserProfile.findOne({ email: "admin@niyat.com" });
        if (!devProfile) {
          devProfile = await UserProfile.create({
            firebaseUid: "dev_admin_uid_001",
            name: "NIYAT Store Admin",
            email: "admin@niyat.com",
            role: "ADMIN",
            status: "ACTIVE",
          });
        } else if (devProfile.role !== "ADMIN") {
          devProfile.role = "ADMIN";
          await devProfile.save();
        }
        return {
          token: { uid: devProfile.firebaseUid, email: devProfile.email } as any,
          profile: devProfile,
        };
      }
    }

    // 2. Try Bearer token from request headers
    const authHeader = req?.headers.get("authorization");
    if (authHeader && authHeader.startsWith("Bearer ")) {
      const idToken = authHeader.substring(7).trim();
      if (idToken) {
        decoded = await verifyIdToken(idToken);
      }
    }

    // 3. Fall back to __session or __distributor_session cookies (check both independently so a stale cookie never shadows a valid one)
    const cookieCandidates: string[] = [];
    if (!decoded) {
      let primarySession: string | undefined;
      let distributorSession: string | undefined;
      if (req) {
        primarySession = req.cookies?.get("__session")?.value;
        distributorSession = req.cookies?.get("__distributor_session")?.value;
      } else {
        const cookieStore = await cookies();
        primarySession = cookieStore.get("__session")?.value;
        distributorSession = cookieStore.get("__distributor_session")?.value;
      }

      if (primarySession) cookieCandidates.push(primarySession);
      if (distributorSession && distributorSession !== primarySession) {
        cookieCandidates.push(distributorSession);
      }

      for (const cookieVal of cookieCandidates) {
        decoded = await verifySessionCookie(cookieVal);
        if (!decoded) {
          decoded = await verifyIdToken(cookieVal);
        }
        if (decoded) break;
      }
    }

    // 4. Fallback to custom JWT session token (used for admin & distributor portal authentication)
    if (!decoded) {
      const candidateTokens: string[] = [];
      const bearer = req?.headers.get("authorization");
      if (bearer && bearer.startsWith("Bearer ")) {
        candidateTokens.push(bearer.substring(7).trim());
      }
      candidateTokens.push(...cookieCandidates);

      for (const tokenCandidate of candidateTokens) {
        if (!tokenCandidate) continue;
        try {
          const payload = jwt.verify(tokenCandidate, serverEnv.JWT_SECRET) as any;
          if (payload && (payload.uid || payload.profileId)) {
            await connectToDatabase();
            let profile = null;
            if (payload.profileId) {
              profile = await UserProfile.findById(payload.profileId);
            }
            if (!profile && payload.uid) {
              profile = await UserProfile.findOne({ firebaseUid: payload.uid });
            }

            if (profile && profile.status !== "DISABLED") {
              return {
                token: {
                  uid: profile.firebaseUid,
                  email: profile.email,
                  email_verified: payload.email_verified === true,
                  name: profile.name,
                  role: profile.role,
                } as any,
                profile,
              };
            }
          }
        } catch (_) {}
      }
    }

    if (!decoded || !decoded.uid) {
      return null;
    }

    // 3. Load or link UserProfile in MongoDB
    // Security: never link or re-associate profiles by email unless the email is cryptographically verified (email_verified === true)
    await connectToDatabase();
    const isEmailVerified = decoded.email_verified === true;
    let profile = await UserProfile.findOne({
      $or: [
        { firebaseUid: decoded.uid },
        ...(decoded.email && isEmailVerified
          ? [{ email: decoded.email.toLowerCase() }]
          : []),
      ],
    });

    if (!profile) {
      profile = await UserProfile.create({
        firebaseUid: decoded.uid,
        name: decoded.name || decoded.email?.split("@")[0] || "Customer",
        email: decoded.email?.toLowerCase(),
        role: "CUSTOMER",
        status: "ACTIVE",
        communicationPreferences: { marketingEmail: false },
      });
    } else if (profile.firebaseUid !== decoded.uid && isEmailVerified) {
      profile.firebaseUid = decoded.uid;
      await profile.save();
    }

    if (profile.status === "DISABLED") {
      return null;
    }

    return {
      token: decoded,
      profile,
    };
  } catch (error) {
    console.error("Authentication extraction error:", error);
    return null;
  }
}
