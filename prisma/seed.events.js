import "dotenv/config";
import { prisma } from "../src/lib/prisma.js";

/**
 * Seeds sample events covering draft, cancelled, upcoming, active, and completed
 * states for local testing of Member 5's Events API.
 */
async function main() {
  const now = new Date();
  const hourMs = 60 * 60 * 1000;

  const organizer = await prisma.user.upsert({
    where: { email: "seed-organizer@nimbus.local" },
    update: {},
    create: {
      googleSub: "seed-google-sub-organizer",
      email: "seed-organizer@nimbus.local",
      emailVerified: true,
      name: "Seed Organizer",
      role: "ORGANIZER",
    },
  });

  const club = await prisma.club.upsert({
    where: { name: "Nimbus Tech Club" },
    update: {},
    create: {
      name: "Nimbus Tech Club",
      description: "Sample club for local event timeline testing",
    },
  });

  const sampleEvents = [
    {
      id: "10000000-0000-4000-8000-000000000001",
      title: "Draft Internal Workshop",
      type: "workshop",
      description: "Should never appear in student timeline",
      venue: "Room 101",
      startTime: new Date(now.getTime() + 48 * hourMs),
      endTime: new Date(now.getTime() + 50 * hourMs),
      status: "DRAFT",
      clubId: club.id,
      createdById: organizer.id,
    },
    {
      id: "10000000-0000-4000-8000-000000000002",
      title: "Completed Orientation Session",
      type: "orientation",
      description: "Past event already concluded",
      venue: "Auditorium B",
      startTime: new Date(now.getTime() - 24 * hourMs),
      endTime: new Date(now.getTime() - 22 * hourMs),
      status: "PUBLISHED",
      publishedAt: new Date(now.getTime() - 72 * hourMs),
      clubId: club.id,
      createdById: organizer.id,
    },
    {
      id: "10000000-0000-4000-8000-000000000003",
      title: "Live Hackathon Check-In",
      type: "competition",
      description: "Currently active event with open attendance window",
      venue: "Main Auditorium",
      startTime: new Date(now.getTime() - 1 * hourMs),
      endTime: new Date(now.getTime() + 2 * hourMs),
      attendanceOpensAt: new Date(now.getTime() - 1 * hourMs),
      attendanceClosesAt: new Date(now.getTime() + 2 * hourMs),
      pointTier: "FLAGSHIP",
      status: "PUBLISHED",
      publishedAt: new Date(now.getTime() - 48 * hourMs),
      clubId: club.id,
      createdById: organizer.id,
    },
    {
      id: "10000000-0000-4000-8000-000000000004",
      title: "Cancelled Robotics Demo",
      type: "demo",
      description: "Rescheduled due to venue maintenance",
      venue: "Robotics Lab",
      startTime: new Date(now.getTime() + 6 * hourMs),
      endTime: new Date(now.getTime() + 8 * hourMs),
      status: "CANCELLED",
      publishedAt: new Date(now.getTime() - 48 * hourMs),
      cancelledAt: new Date(now.getTime() - 2 * hourMs),
      clubId: club.id,
      createdById: organizer.id,
    },
    {
      id: "10000000-0000-4000-8000-000000000005",
      title: "Upcoming Flutter Architecture Talk",
      type: "talk",
      description: "Deep dive into Flutter + REST integration",
      venue: "Seminar Hall 2",
      startTime: new Date(now.getTime() + 24 * hourMs),
      endTime: new Date(now.getTime() + 26 * hourMs),
      status: "PUBLISHED",
      publishedAt: new Date(now.getTime() - 12 * hourMs),
      clubId: club.id,
      createdById: organizer.id,
    },
  ];

  for (const eventData of sampleEvents) {
    await prisma.event.upsert({
      where: { id: eventData.id },
      update: eventData,
      create: eventData,
    });
  }

  console.log(`Seeded ${sampleEvents.length} sample events.`);
}

main()
  .catch((err) => {
    console.error("Failed to seed events:", err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
