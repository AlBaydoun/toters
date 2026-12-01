import type { NativeStackScreenProps } from "@react-navigation/native-stack";

export type RootStackParamList = {
  Login: undefined;
  Apply: undefined;
  Shift: undefined;
  Feedback: undefined;
  Offer: { assignmentId: string; orderId: string };
  Delivery: { orderId: string };
  Chat: { orderId: string };
  AgeCheck: { orderId: string; requiredAge: number };
};

export type ScreenProps<T extends keyof RootStackParamList> = NativeStackScreenProps<
  RootStackParamList,
  T
>;
